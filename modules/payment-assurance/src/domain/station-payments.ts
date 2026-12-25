import type { ChargerId, Instant } from '@csp/shared-kernel';
import { byCode, type KnownAttempt, type KnownSession, type PaymentFact } from './facts.ts';
import {
  answerOf,
  deadlineOf,
  evaluate,
  type Finding,
  type FindingKind,
  type FindingStatus,
  sameAnswer,
} from './findings.ts';
import { addFact, anchorOf, type Hold, lastFactAt, newHold, totals } from './hold.ts';
import { type Match, matchHold, sessionOf } from './matching.ts';
import type { PaymentPolicy } from './policy.ts';

/**
 * StationPayments — one aggregate per charging station (ADR 0015, following ADR 0020). Holds,
 * attempts and sessions are entities inside it: a hold can arrive before its attempt, may match no
 * attempt, and a second hold must find the first, and all three topics it reads
 * (`payment-events.v1`, `attempts.v1`, `sessions.v1`) are keyed by station, so a single writer owns
 * it and the boundary costs no contention.
 *
 * Invariants (spec §4–§8):
 *  - Each payment fact counts once (deduplicated by its ID within its hold); each attempt and
 *    session event is applied at most once (one seq high-water mark per topic).
 *  - A hold has at most one finding. It is first published when the hold is due (the station's
 *    clock passes its deadline) or on a flush, and revised only when its answer changes.
 *  - A finding's answer is a function of the hold's facts, the attempts, the sessions and the
 *    policy, reading facts by their own time: not of arrival order, duplicates, or when it ran.
 *  - A finding is never deleted: a hold whose rule stops applying is `Withdrawn`, and one whose
 *    money came back is `Resolved`.
 *  - Ticks move only the time that decides what is due; pruning follows event time alone.
 */
export type StationPayments = {
  readonly chargerId: ChargerId;
  readonly version: number;
  /** High-water mark of `attempts.v1` seqs applied. */
  readonly lastAttemptSeq: number;
  /** High-water mark of `sessions.v1` seqs applied. */
  readonly lastSessionSeq: number;
  /** Latest event time seen on any input: decides what is due, and what is pruned. */
  readonly watermark: Instant | null;
  /** Latest tick from the pipeline's clock (spec §8): decides what is due, never what is pruned. */
  readonly tickedTo: Instant | null;
  /** Facts, holds, attempts and sessions before this instant have been pruned. */
  readonly prunedBefore: Instant | null;
  readonly attempts: readonly KnownAttempt[];
  readonly sessions: readonly KnownSession[];
  readonly holds: readonly Hold[];
  /** The last published finding of each hold that has one. */
  readonly findings: readonly Finding[];
  /** Facts that came too late to count: dated before the prune horizon, for a hold no longer held. */
  readonly lateFacts: number;
  /** Last assigned output-event number: payment-findings.v1 consumers deduplicate on it. */
  readonly eventCount: number;
};

export type PaymentInput =
  | { readonly kind: 'Payment'; readonly fact: PaymentFact }
  | { readonly kind: 'Attempt'; readonly seq: number; readonly at: Instant; readonly attempt: KnownAttempt }
  | { readonly kind: 'Session'; readonly seq: number; readonly at: Instant; readonly session: KnownSession }
  /** The station has been quiet: its clock may move to `at` for deciding what is due. */
  | { readonly kind: 'Tick'; readonly at: Instant }
  /** The source is finished: check every hold whose deadline can be known. */
  | { readonly kind: 'Flush' };

export type PaymentDomainEvent =
  | { readonly type: 'PaymentFindingRaised'; readonly at: Instant; readonly finding: Finding }
  | {
      readonly type: 'PaymentFindingRevised';
      readonly at: Instant;
      readonly finding: Finding;
      readonly previous: {
        readonly kind: FindingKind;
        readonly status: FindingStatus;
        readonly revision: number;
      };
    };

export type NumberedEvent = PaymentDomainEvent & { readonly seq: number };
export type PaymentsResult = { readonly state: StationPayments; readonly events: readonly NumberedEvent[] };

export const emptyStationPayments = (chargerId: ChargerId): StationPayments => ({
  chargerId,
  version: 0,
  lastAttemptSeq: 0,
  lastSessionSeq: 0,
  watermark: null,
  tickedTo: null,
  prunedBefore: null,
  attempts: [],
  sessions: [],
  holds: [],
  findings: [],
  lateFacts: 0,
  eventCount: 0,
});

const PRUNE_STEP_MS = 60 * 60_000;

const later = (a: Instant | null, b: Instant): Instant => (a === null || b > a ? b : a);

/** Holds in the order they were placed; a tie goes to the lower payment reference. */
const precedes = (x: Hold, y: Hold): boolean => {
  const ax = anchorOf(x);
  const ay = anchorOf(y);
  return ax < ay || (ax === ay && byCode(x.paymentRef, y.paymentRef) < 0);
};

const apply = (s: StationPayments, input: PaymentInput): StationPayments => {
  switch (input.kind) {
    case 'Payment': {
      const f = input.fact;
      const i = s.holds.findIndex((h) => h.paymentRef === f.paymentRef);
      if (i === -1) {
        if (s.prunedBefore !== null && f.at < s.prunedBefore) return { ...s, lateFacts: s.lateFacts + 1 };
        return { ...s, watermark: later(s.watermark, f.at), holds: [...s.holds, newHold(f)] };
      }
      const added = addFact(s.holds[i] as Hold, f);
      if (added === null) return s; // a duplicate
      const holds = [...s.holds];
      holds[i] = added;
      return { ...s, watermark: later(s.watermark, f.at), holds };
    }
    case 'Attempt': {
      if (input.seq <= s.lastAttemptSeq) return s;
      const a = input.attempt;
      return {
        ...s,
        lastAttemptSeq: input.seq,
        watermark: later(s.watermark, input.at),
        attempts: [...s.attempts.filter((x) => x.attemptId !== a.attemptId), a],
      };
    }
    case 'Session': {
      if (input.seq <= s.lastSessionSeq) return s;
      const x = input.session;
      return {
        ...s,
        lastSessionSeq: input.seq,
        watermark: later(s.watermark, input.at),
        sessions: [...s.sessions.filter((y) => y.sessionId !== x.sessionId), x],
      };
    }
    case 'Tick':
      return s.tickedTo !== null && input.at <= s.tickedTo ? s : { ...s, tickedTo: input.at };
    case 'Flush':
      return s;
  }
};

type Checked = { readonly hold: Hold; readonly match: Match | null; readonly deadline: Instant | null };

const checkAll = (s: StationPayments, p: PaymentPolicy): Checked[] =>
  s.holds.map((hold) => {
    const match = matchHold(hold, s.attempts, s.sessions, p);
    return { hold, match, deadline: deadlineOf(hold, match, p) };
  });

/**
 * Checks every due hold and publishes what changed (spec §6–§8). A hold whose deadline can't be
 * known yet (its attempt is open, or its session still running) waits, even on a flush.
 */
const settle = (
  s: StationPayments,
  p: PaymentPolicy,
  flush: boolean,
  events: PaymentDomainEvent[],
): StationPayments => {
  const now = s.tickedTo === null ? s.watermark : later(s.watermark, s.tickedTo);
  const checked = checkAll(s, p);
  const sameAttempt = new Map<string, Hold[]>();
  for (const c of checked)
    if (c.match !== null) {
      const id = c.match.attempt.attemptId;
      sameAttempt.set(id, [...(sameAttempt.get(id) ?? []), c.hold]);
    }
  const published = new Map(s.findings.map((f) => [f.paymentRef, f]));
  let changed = false;
  const holds = s.holds.map((h) => h);
  const order = [...checked].sort((x, y) =>
    precedes(x.hold, y.hold) ? -1 : precedes(y.hold, x.hold) ? 1 : 0,
  );
  for (const { hold, match, deadline } of order) {
    if (deadline === null) continue;
    if (!flush && (now === null || now < deadline)) continue;
    const placed = anchorOf(hold);
    const earlierOpen =
      match !== null &&
      (sameAttempt.get(match.attempt.attemptId) ?? []).some(
        (o) => o !== hold && precedes(o, hold) && totals(o, placed).open > 0,
      );
    const next = evaluate(hold, match, deadline, earlierOpen, p);
    const at = (now !== null && now > deadline ? now : deadline) as Instant;
    if (!hold.checked) {
      const i = holds.indexOf(hold);
      holds[i] = { ...hold, checked: true };
      changed = true;
    }
    const prev = published.get(hold.paymentRef);
    if (prev === undefined) {
      if (next === null) continue;
      const finding: Finding = { ...next, revision: 1 };
      published.set(hold.paymentRef, finding);
      events.push({ type: 'PaymentFindingRaised', at, finding });
      changed = true;
      continue;
    }
    const answer = next ?? {
      ...answerOf(prev),
      status: 'Withdrawn' as const,
      recommendation: { refund: 0, release: 0 },
    };
    if (sameAnswer(answerOf(prev), answer)) continue;
    const finding: Finding = { ...answer, revision: prev.revision + 1 };
    published.set(hold.paymentRef, finding);
    events.push({
      type: 'PaymentFindingRevised',
      at,
      finding,
      previous: { kind: prev.kind, status: prev.status, revision: prev.revision },
    });
    changed = true;
  }
  if (!changed) return s;
  return {
    ...s,
    holds,
    findings: [...published.values()].sort((x, y) => byCode(x.paymentRef, y.paymentRef)),
  };
};

/**
 * Prunes behind the station's event-time clock (never the tick), in steps. A hold stays while it
 * moved money within the retention, or has an `Open` finding, or hasn't been checked yet, up to the
 * hard cap. An attempt stays while a kept hold matches it, a session while a kept attempt uses it.
 */
const prune = (s: StationPayments, p: PaymentPolicy): StationPayments => {
  if (s.watermark === null) return s;
  const horizon = (s.watermark - p.retentionMs) as Instant;
  if (s.prunedBefore !== null && horizon - s.prunedBefore < PRUNE_STEP_MS) return s;
  const cap = s.watermark - p.maxRetentionMs;
  const open = new Set(s.findings.filter((f) => f.status === 'Open').map((f) => f.paymentRef));
  const keep = (h: Hold) =>
    anchorOf(h) >= cap && (lastFactAt(h) >= horizon || open.has(h.paymentRef) || !h.checked);
  const holds = s.holds.filter(keep);
  const kept = new Set(holds.map((h) => h.paymentRef));
  const matched = new Set<string>();
  for (const h of holds) {
    const m = matchHold(h, s.attempts, s.sessions, p);
    if (m !== null) matched.add(m.attempt.attemptId);
  }
  const attempts = s.attempts.filter(
    (a) => matched.has(a.attemptId) || a.startedAt >= horizon - p.matchWindowMs || a.status === 'Open',
  );
  const used = new Set(
    attempts.map((a) => sessionOf(a, s.sessions)?.sessionId).filter((x) => x !== undefined),
  );
  const sessions = s.sessions.filter((x) => used.has(x.sessionId) || (x.endedAt ?? x.startedAt) >= horizon);
  return {
    ...s,
    prunedBefore: horizon,
    holds,
    attempts,
    sessions,
    findings: s.findings.filter((f) => kept.has(f.paymentRef)),
  };
};

/**
 * Applies a batch of inputs to one station, then checks what is due and prunes. A batch whose
 * every input was a replay returns the same state and no events.
 */
export const applyInputs = (
  state: StationPayments,
  inputs: readonly PaymentInput[],
  p: PaymentPolicy,
): PaymentsResult => {
  let s = state;
  for (const input of inputs) s = apply(s, input);
  const flush = inputs.some((i) => i.kind === 'Flush');
  if (s === state && !flush) return { state, events: [] };
  const events: PaymentDomainEvent[] = [];
  s = settle(s, p, flush, events);
  s = prune(s, p);
  const numbered = events.map((e, i) => ({ ...e, seq: state.eventCount + i + 1 }));
  return { state: { ...s, eventCount: state.eventCount + numbered.length }, events: numbered };
};

/** The earliest deadline among holds not yet checked: when this station next needs a look. */
export const nextCheckAt = (s: StationPayments, p: PaymentPolicy): Instant | null => {
  let next: Instant | null = null;
  for (const c of checkAll(s, p))
    if (!c.hold.checked && c.deadline !== null && (next === null || c.deadline < next)) next = c.deadline;
  return next;
};

/** The station's event-time clock: the latest event time seen, never a tick. */
export const clockOf = (s: StationPayments): Instant | null => s.watermark;
