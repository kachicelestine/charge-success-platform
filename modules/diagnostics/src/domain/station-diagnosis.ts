import type { ChargerId, Instant } from '@csp/shared-kernel';
import { type Attribution, type Domain, type FailedAttempt, sameAnswer } from './attribution.ts';
import { type AttributionPolicy, attribute } from './attribution-policy.ts';
import { type EvidenceFact, evseOf, type Fact, isEvidence } from './fact.ts';

/**
 * StationDiagnosis — one aggregate per charging station (ADR 0020). Failure cases are entities
 * inside it, because a case's answer depends on the station's facts around the attempt, and both
 * topics it reads (`charger-events.v1` and `attempts.v1`) are keyed by station, so a single writer
 * owns it and the boundary costs no contention. Mirrors `StationActivity` (ADR 0008).
 *
 * Invariants:
 *  - Each charger event and each attempt event is applied at most once (seq high-water marks).
 *  - Each failed attempt gets exactly one failure case, with one domain or Unknown with a reason.
 *  - A case is classified once its window is complete: when charger time passes its decision plus
 *    the post-decision window, or when the stream is flushed.
 *  - A case's evidence bundle is never empty, and it records the policy version that decided it.
 *  - Reclassification appends: a late fact that changes the answer adds a revision; nothing is
 *    overwritten, and an unchanged answer emits nothing.
 *  - The answer depends on the set of facts in the window, not the order the two topics arrived in,
 *    while attempts lag charger events by less than the hard retention cap. Evidence is kept for
 *    the retention behind the slower of the two topics, so a consumer catching up on one topic
 *    never prunes what the other still needs.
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
};

export type StationDiagnosis = {
  readonly chargerId: ChargerId;
  readonly version: number;
  /** High-water mark of `charger-events.v1` seqs applied. */
  readonly lastFactSeq: number;
  /** High-water mark of `attempts.v1` seqs applied. */
  readonly lastAttemptSeq: number;
  /** Latest charger event time seen. Attempts never move it. */
  readonly watermark: Instant | null;
  /** Latest attempts.v1 event time seen: how far charging-sessions has reported this station. */
  readonly attemptsWatermark: Instant | null;
  /** Facts before this instant have been pruned. */
  readonly prunedBefore: Instant | null;
  readonly facts: readonly HeldFact[];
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
  watermark: null,
  attemptsWatermark: null,
  prunedBefore: null,
  facts: [],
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

const classify = (
  s: StationDiagnosis,
  a: FailedAttempt,
  p: AttributionPolicy,
): { readonly attribution: Attribution; readonly evidence: readonly number[] } => {
  const evidenceExpired = s.prunedBefore !== null && a.startedAt < s.prunedBefore;
  const counted = s.facts.filter((f) => countsFor(f, a, p));
  const attribution = attribute(a, windowOf(counted, a, p), { evidenceExpired });
  const evidence = [...new Set([...a.evidence, ...attribution.used])].sort((x, y) => x - y);
  return { attribution, evidence };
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
      const cases = s.cases.map((c) => {
        if (f.at < c.attempt.startedAt || f.at > windowEnd(c.attempt, p)) return c;
        if (!countsFor(held, c.attempt, p)) return c;
        const next = classify(s, c.attempt, p);
        if (sameAnswer(next.attribution, c.attribution)) return c;
        const revised: FailureCase = { ...c, ...next, policyVersion: p.version, revision: c.revision + 1 };
        events.push({
          type: 'FailureReclassified',
          at: f.at,
          failure: revised,
          previous: { domain: c.attribution.domain, rule: c.attribution.rule, revision: c.revision },
        });
        return revised;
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
  }

  // Classify every pending attempt whose window is complete (all of them on a flush).
  const due = s.pending
    .filter((a) => input.kind === 'Flush' || (s.watermark !== null && windowEnd(a, p) <= s.watermark))
    .sort(byDecision);
  if (due.length) {
    const cases = [...s.cases];
    for (const a of due) {
      const failure: FailureCase = {
        attempt: a,
        ...classify(s, a, p),
        policyVersion: p.version,
        revision: 1,
      };
      cases.push(failure);
      events.push({ type: 'FailureClassified', at: a.decidedAt, failure });
    }
    const done = new Set(due.map((a) => a.attemptId));
    s = { ...s, cases, pending: s.pending.filter((a) => !done.has(a.attemptId)) };
  }

  // Keep evidence and classified cases for the retention behind the slower topic, and never longer
  // than the hard cap behind the charger's. Never prune into a pending attempt's window: one decided
  // long after it started (a charger silent through an outage) still needs its start. Pruned in
  // steps, so a busy station doesn't rescan its facts on every event.
  if (s.watermark !== null) {
    const slower = s.attemptsWatermark === null ? -Infinity : Math.min(s.watermark, s.attemptsWatermark);
    let horizon = Math.max(s.watermark - p.maxRetentionMs, slower - p.retentionMs) as Instant;
    for (const a of s.pending) if (a.startedAt < horizon) horizon = a.startedAt;
    if (s.prunedBefore === null || horizon - s.prunedBefore >= PRUNE_STEP_MS) {
      s = {
        ...s,
        prunedBefore: horizon,
        facts: s.facts.some((f) => f.at < horizon) ? s.facts.filter((f) => f.at >= horizon) : s.facts,
        cases: s.cases.some((c) => windowEnd(c.attempt, p) < horizon)
          ? s.cases.filter((c) => windowEnd(c.attempt, p) >= horizon)
          : s.cases,
      };
    }
  }

  if (s === state) return { state, events: [] };
  const numbered = events.map((e, i) => ({ ...e, seq: state.eventCount + i + 1 }));
  return { state: { ...s, eventCount: state.eventCount + numbered.length }, events: numbered };
};
