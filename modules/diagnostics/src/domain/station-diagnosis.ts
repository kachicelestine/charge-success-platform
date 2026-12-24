import type { ChargerId, Instant } from '@csp/shared-kernel';
import { type Attribution, type Domain, type FailedAttempt, sameAnswer } from './attribution.ts';
import { type AttributionPolicy, attribute } from './attribution-policy.ts';
import { type EvidenceFact, evseOf, type Fact, isEvidence } from './fact.ts';
import type { SessionSupply } from './supply.ts';

/**
 * StationDiagnosis — one aggregate per charging station (ADR 0020). Failure cases are entities
 * inside it, because a case's answer depends on the station's facts around the attempt, and the
 * topics it reads (`charger-events.v1`, `attempts.v1` and `signals.v1`) are all keyed by station,
 * so a single writer owns it and the boundary costs no contention. Mirrors `StationActivity`
 * (ADR 0008).
 *
 * Invariants:
 *  - Each charger event, attempt event and signal is applied at most once (seq high-water marks).
 *  - Each failed attempt gets exactly one failure case, with one domain or Unknown with a reason.
 *  - A case is classified once its window is complete: when charger time passes its decision plus
 *    the post-decision window, or when the stream is flushed. Under a policy that reads supply
 *    verdicts, an attempt whose transaction ended in its window also waits for that transaction's
 *    verdict, until charger time passes the window by `supplyWaitMs` (ADR 0022).
 *  - A case's evidence bundle is never empty, and it records the policy version that decided it.
 *  - Reclassification appends: a late fact that changes the answer adds a revision; nothing is
 *    overwritten, and an unchanged answer emits nothing.
 *  - The answer depends on the set of facts and verdicts in the window, not the order the topics
 *    arrived in, while attempts and verdicts lag charger events by less than the hard retention cap.
 *    Evidence is kept for the retention behind the slower of charger events and attempts, so a
 *    consumer catching up on one topic never prunes what the other still needs. A case classified
 *    before its verdict arrived keeps its window until it does, so the verdict still reclassifies it.
 *  - A verdict counts for a case exactly when the transaction end it judges counts: matched by that
 *    end's seq, never by arrival.
 *  - Which facts count for a case is decided by the charger-event stream alone (`countsFor`): a
 *    fact counts if it arrived before charger time completed the window, or while the whole window
 *    is still within the retention. A later fact counts for no case, in every interleaving.
 */
export type FailureCase = {
  readonly attempt: FailedAttempt;
  readonly attribution: Attribution;
  readonly policyVersion: string;
  /** 1 for the first classification, then one more per reclassification. */
  readonly revision: number;
  /** The attempt's own evidence and the facts the rule used, as charger-event seqs. */
  readonly evidence: readonly number[];
  /**
   * Transaction ends in the window whose supply verdict hadn't arrived when the case was decided:
   * each one's arrival re-runs the rules. Always empty under a policy that reads no verdicts.
   */
  readonly awaitingSupply: readonly number[];
};

export type StationDiagnosis = {
  readonly chargerId: ChargerId;
  readonly version: number;
  /** High-water mark of `charger-events.v1` seqs applied. */
  readonly lastFactSeq: number;
  /** High-water mark of `attempts.v1` seqs applied. */
  readonly lastAttemptSeq: number;
  /** High-water mark of `signals.v1` seqs applied. */
  readonly lastSupplySeq: number;
  /** Latest charger event time seen. Attempts never move it. */
  readonly watermark: Instant | null;
  /** Latest attempts.v1 event time seen: how far charging-sessions has reported this station. */
  readonly attemptsWatermark: Instant | null;
  /** Facts before this instant have been pruned. */
  readonly prunedBefore: Instant | null;
  readonly facts: readonly HeldFact[];
  /** Supply verdicts, pruned with the facts of their transaction's end. */
  readonly supplies: readonly SessionSupply[];
  /** Failed attempts waiting for their window to complete. */
  readonly pending: readonly FailedAttempt[];
  /** Classified cases kept for the retention, so late facts can reclassify them. */
  readonly cases: readonly FailureCase[];
  /** Last assigned output-event number: failures.v1 consumers deduplicate on it. */
  readonly eventCount: number;
};

/** An evidence fact as held: with the station's charger time when it arrived. */
export type HeldFact = EvidenceFact & { readonly arrived: Instant };

export type DiagnosisInput =
  | { readonly kind: 'Fact'; readonly fact: Fact }
  /** An attempts.v1 event: `failed` when it reports a failure, null for a start or a success. */
  | {
      readonly kind: 'Attempt';
      readonly seq: number;
      readonly at: Instant;
      readonly failed: FailedAttempt | null;
    }
  /** A signals.v1 event: `supply` when it judges a session's supply, null for any other kind. */
  | { readonly kind: 'Supply'; readonly seq: number; readonly supply: SessionSupply | null }
  /** The source is finished or idle: classify whatever is pending with the facts at hand. */
  | { readonly kind: 'Flush' };

export type DiagnosisEvent =
  | { readonly type: 'FailureClassified'; readonly at: Instant; readonly failure: FailureCase }
  | {
      readonly type: 'FailureReclassified';
      readonly at: Instant;
      readonly failure: FailureCase;
      readonly previous: { readonly domain: Domain; readonly rule: string; readonly revision: number };
    };

export type NumberedEvent = DiagnosisEvent & { readonly seq: number };
export type DiagnosisResult = { readonly state: StationDiagnosis; readonly events: readonly NumberedEvent[] };

export const emptyStationDiagnosis = (chargerId: ChargerId): StationDiagnosis => ({
  chargerId,
  version: 0,
  lastFactSeq: 0,
  lastAttemptSeq: 0,
  lastSupplySeq: 0,
  watermark: null,
  attemptsWatermark: null,
  prunedBefore: null,
  facts: [],
  supplies: [],
  pending: [],
  cases: [],
  eventCount: 0,
});

const PRUNE_STEP_MS = 5 * 60_000;

const windowEnd = (a: FailedAttempt, p: AttributionPolicy): Instant =>
  (a.decidedAt + p.postDecisionMs) as Instant;

const hasRef = (f: EvidenceFact): f is Extract<EvidenceFact, { transactionRef: string }> =>
  'transactionRef' in f;

/**
 * Whether a held fact counts for an attempt. On time: it arrived before the station's charger time
 * completed the window. Late: it arrived while the whole window was still within the retention, so
 * the window is still held in full whichever topic is ahead. Anything later counts for nothing.
 * Both tests read only the charger-event stream and the attempt, never how the topics interleaved.
 */
const countsFor = (f: HeldFact, a: FailedAttempt, p: AttributionPolicy): boolean =>
  f.arrived < windowEnd(a, p) || f.arrived - p.retentionMs <= a.startedAt;

/**
 * The facts that belong to an attempt. Its transactions' facts count until the post-decision window
 * ends, because a charger sends the stop reason after it restarts. Its EVSE's and the station's
 * other facts count until the EVSE is reported available again, so the next driver's facts never
 * leak into this attempt. An attempt on EVSE 0 (a card refused before any plug-in) sees only the
 * station's facts.
 */
export const windowOf = <F extends EvidenceFact>(
  facts: readonly F[],
  a: FailedAttempt,
  p: AttributionPolicy,
): F[] => {
  const end = windowEnd(a, p);
  let freed = end;
  for (const f of facts)
    if (
      f.kind === 'StatusReported' &&
      a.evseId !== 0 &&
      f.evseId === a.evseId &&
      f.availability === 'Available' &&
      f.at >= a.decidedAt &&
      f.at < freed
    )
      freed = f.at;
  const refs = new Set<string>();
  for (const f of facts)
    if (
      f.kind === 'TransactionStarted' &&
      a.evseId !== 0 &&
      f.evseId === a.evseId &&
      f.at >= a.startedAt &&
      f.at <= a.decidedAt
    )
      refs.add(f.transactionRef);
  return facts.filter((f) => {
    if (f.at < a.startedAt) return false;
    if (hasRef(f)) return refs.has(f.transactionRef) && f.at <= end;
    const evse = evseOf(f);
    return f.at <= freed && (evse === null || (a.evseId !== 0 && evse === a.evseId));
  });
};

type Classified = Pick<FailureCase, 'attribution' | 'evidence' | 'awaitingSupply'>;

/**
 * Runs the rules on an attempt's window. Under a policy that reads supply verdicts, each transaction
 * that ended in the window brings its verdict, matched by the end's seq; an end whose verdict hasn't
 * arrived is listed in `awaitingSupply`. A window cut by the retention reads no verdicts.
 */
const classify = (s: StationDiagnosis, a: FailedAttempt, p: AttributionPolicy): Classified => {
  const evidenceExpired = s.prunedBefore !== null && a.startedAt < s.prunedBefore;
  const window = windowOf(
    s.facts.filter((f) => countsFor(f, a, p)),
    a,
    p,
  );
  const supplies: SessionSupply[] = [];
  const awaitingSupply: number[] = [];
  if (p.supplyWaitMs !== null && !evidenceExpired)
    for (const f of window)
      if (f.kind === 'TransactionEnded') {
        const verdict = s.supplies.find((x) => x.sourceSeq === f.seq);
        if (verdict) supplies.push(verdict);
        else awaitingSupply.push(f.seq);
      }
  const attribution = attribute(a, window, { evidenceExpired, supplies });
  const evidence = [...new Set([...a.evidence, ...attribution.used])].sort((x, y) => x - y);
  return { attribution, evidence, awaitingSupply: awaitingSupply.sort((x, y) => x - y) };
};

const sameSeqs = (x: readonly number[], y: readonly number[]) =>
  x.length === y.length && x.every((v, i) => v === y[i]);

/**
 * A classified case waits for its verdicts until the hard cap behind the charger passes its start
 * (ADR 0022). Decided by charger time, not by when a prune step last ran, so a verdict past the cap
 * counts for nothing even before the step that clears the wait.
 */
const stillWaits = (c: FailureCase, s: StationDiagnosis, p: AttributionPolicy): boolean =>
  c.awaitingSupply.length > 0 &&
  (s.watermark === null || c.attempt.startedAt >= s.watermark - p.maxRetentionMs);

/**
 * Re-runs the rules on a classified case after something in its window arrived late. A different
 * answer appends a revision; the same answer emits nothing and keeps the case's evidence, though
 * what it still waits for may change.
 */
const revisit = (
  s: StationDiagnosis,
  c: FailureCase,
  p: AttributionPolicy,
  at: Instant,
  events: DiagnosisEvent[],
): FailureCase => {
  const next = classify(s, c.attempt, p);
  if (sameAnswer(next.attribution, c.attribution))
    return sameSeqs(next.awaitingSupply, c.awaitingSupply)
      ? c
      : { ...c, awaitingSupply: next.awaitingSupply };
  const revised: FailureCase = { ...c, ...next, policyVersion: p.version, revision: c.revision + 1 };
  events.push({
    type: 'FailureReclassified',
    at,
    failure: revised,
    previous: { domain: c.attribution.domain, rule: c.attribution.rule, revision: c.revision },
  });
  return revised;
};

const byDecision = (x: FailedAttempt, y: FailedAttempt) =>
  x.decidedAt - y.decidedAt || (x.attemptId < y.attemptId ? -1 : x.attemptId > y.attemptId ? 1 : 0);

export const applyInput = (
  state: StationDiagnosis,
  input: DiagnosisInput,
  p: AttributionPolicy,
): DiagnosisResult => {
  let s: StationDiagnosis = state;
  const events: DiagnosisEvent[] = [];

  if (input.kind === 'Fact') {
    const f = input.fact;
    if (f.seq <= s.lastFactSeq) return { state, events: [] };
    const watermark = s.watermark === null || f.at > s.watermark ? f.at : s.watermark;
    const held: HeldFact | null = isEvidence(f) ? { ...f, arrived: watermark } : null;
    s = { ...s, lastFactSeq: f.seq, watermark, facts: held ? [...s.facts, held] : s.facts };
    // A late fact inside a classified window can change its answer: re-run, append if it did.
    if (held) {
      const current = s;
      const cases = s.cases.map((c) => {
        if (f.at < c.attempt.startedAt || f.at > windowEnd(c.attempt, p)) return c;
        if (!countsFor(held, c.attempt, p)) return c;
        return revisit(current, c, p, f.at, events);
      });
      s = { ...s, cases };
    }
  } else if (input.kind === 'Attempt') {
    if (input.seq <= s.lastAttemptSeq) return { state, events: [] };
    const a = input.failed;
    const known =
      a === null ||
      s.pending.some((x) => x.attemptId === a.attemptId) ||
      s.cases.some((c) => c.attempt.attemptId === a.attemptId);
    s = {
      ...s,
      lastAttemptSeq: input.seq,
      attemptsWatermark:
        s.attemptsWatermark === null || input.at > s.attemptsWatermark ? input.at : s.attemptsWatermark,
      pending: known ? s.pending : [...s.pending, a],
    };
  } else if (input.kind === 'Supply') {
    if (input.seq <= s.lastSupplySeq) return { state, events: [] };
    const x = input.supply;
    // One verdict per transaction end; one on an end already pruned counts for no case.
    const keep =
      x !== null &&
      (s.prunedBefore === null || x.endedAt >= s.prunedBefore) &&
      !s.supplies.some((y) => y.sourceSeq === x.sourceSeq);
    s = { ...s, lastSupplySeq: input.seq, supplies: keep ? [...s.supplies, x] : s.supplies };
    // A case decided while it waited for this verdict gets its answer again.
    if (keep) {
      const current = s;
      s = {
        ...s,
        cases: s.cases.map((c) =>
          c.awaitingSupply.includes(x.sourceSeq) && stillWaits(c, current, p)
            ? revisit(current, c, p, x.endedAt, events)
            : c,
        ),
      };
    }
  }

  // Classify every pending attempt whose window is complete (all of them on a flush). One still
  // waiting for its transaction's supply verdict waits until charger time passes its window by the
  // policy's wait; then it is decided with what is at hand, and the verdict's arrival re-runs it.
  const watermark = s.watermark;
  const complete = s.pending
    .filter((a) => input.kind === 'Flush' || (watermark !== null && windowEnd(a, p) <= watermark))
    .sort(byDecision);
  if (complete.length) {
    const cases = [...s.cases];
    const done = new Set<string>();
    for (const a of complete) {
      const classified = classify(s, a, p);
      const waiting =
        input.kind !== 'Flush' &&
        classified.awaitingSupply.length > 0 &&
        p.supplyWaitMs !== null &&
        watermark !== null &&
        watermark < windowEnd(a, p) + p.supplyWaitMs;
      if (waiting) continue;
      const failure: FailureCase = { attempt: a, ...classified, policyVersion: p.version, revision: 1 };
      cases.push(failure);
      events.push({ type: 'FailureClassified', at: a.decidedAt, failure });
      done.add(a.attemptId);
    }
    if (done.size) s = { ...s, cases, pending: s.pending.filter((a) => !done.has(a.attemptId)) };
  }

  // Keep evidence and classified cases for the retention behind the slower topic, and never longer
  // than the hard cap behind the charger's. Never prune into a pending attempt's window: one decided
  // long after it started (a charger silent through an outage) still needs its start. Nor into the
  // window of a case still waiting for a supply verdict, up to the hard cap: past it the case stops
  // waiting, and a verdict that comes later counts for nothing. Pruned in steps, so a busy station
  // doesn't rescan its facts on every event.
  if (s.watermark !== null) {
    const slower = s.attemptsWatermark === null ? -Infinity : Math.min(s.watermark, s.attemptsWatermark);
    const cap = s.watermark - p.maxRetentionMs;
    let horizon = Math.max(cap, slower - p.retentionMs) as Instant;
    for (const a of s.pending) if (a.startedAt < horizon) horizon = a.startedAt;
    for (const c of s.cases)
      if (stillWaits(c, s, p) && c.attempt.startedAt < horizon) horizon = c.attempt.startedAt;
    if (s.prunedBefore === null || horizon - s.prunedBefore >= PRUNE_STEP_MS) {
      const cases = s.cases.some((c) => windowEnd(c.attempt, p) < horizon)
        ? s.cases.filter((c) => windowEnd(c.attempt, p) >= horizon)
        : s.cases;
      s = {
        ...s,
        prunedBefore: horizon,
        facts: s.facts.some((f) => f.at < horizon) ? s.facts.filter((f) => f.at >= horizon) : s.facts,
        supplies: s.supplies.some((x) => x.endedAt < horizon)
          ? s.supplies.filter((x) => x.endedAt >= horizon)
          : s.supplies,
        cases: cases.some((c) => c.awaitingSupply.length > 0 && !stillWaits(c, s, p))
          ? cases.map((c) =>
              c.awaitingSupply.length > 0 && !stillWaits(c, s, p) ? { ...c, awaitingSupply: [] } : c,
            )
          : cases,
      };
    }
  }

  if (s === state) return { state, events: [] };
  const numbered = events.map((e, i) => ({ ...e, seq: state.eventCount + i + 1 }));
  return { state: { ...s, eventCount: state.eventCount + numbered.length }, events: numbered };
};
