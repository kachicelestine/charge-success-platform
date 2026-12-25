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
  withdrawal,
} from './findings.ts';
import {
  addFact,
  anchorOf,
  type Hold,
  lastFactAt,
  MAX_FACTS_PER_HOLD,
  newHold,
  pending,
  totals,
} from './hold.ts';
import { endOf, type Match, matchHold, sessionOf } from './matching.ts';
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
 *  - Ticks move only the time that decides what is due; pruning follows event time alone, and the
 *    slower of the two inputs: payment facts, and attempts with sessions. One consumer can lag the
 *    other by up to `maxRetentionMs` and catch up without changing an answer.
 *  - Pruning never changes an answer: a hold stays with every hold its answer reads, an attempt
 *    while a hold that can still arrive could match it, and a retired hold never comes back.
 */
export type StationPayments = {
  readonly chargerId: ChargerId;
  readonly version: number;
  /** High-water mark of `attempts.v1` seqs applied. */
  readonly lastAttemptSeq: number;
  /** High-water mark of `sessions.v1` seqs applied. */
  readonly lastSessionSeq: number;
  /** Latest event time seen on any input: decides what is due, and the hard cap on what is kept. */
  readonly watermark: Instant | null;
  /** Latest payment fact time seen: one of the two clocks pruning waits for (spec §8). */
  readonly paymentsClock: Instant | null;
  /** Latest attempt or session time seen: the other. */
  readonly chargingClock: Instant | null;
  /** Latest tick from the pipeline's clock (spec §8): decides what is due, never what is pruned. */
  readonly tickedTo: Instant | null;
  /** Facts, holds, attempts and sessions before this instant have been pruned. Never moves back. */
  readonly prunedBefore: Instant | null;
  /** The hard cap the last prune applied: it steps on its own while a stalled input holds the horizon. */
  readonly cappedBefore: Instant | null;
  readonly attempts: readonly KnownAttempt[];
  readonly sessions: readonly KnownSession[];
  readonly holds: readonly Hold[];
  /** The last published finding of each hold that has one. */
  readonly findings: readonly Finding[];
  /**
   * Payment references retired by pruning, each with the event time it left: a fact for one counts
   * as late rather than starting a new hold that lacks its money. Kept `maxRetentionMs`.
   */
  readonly retired: readonly RetiredHold[];
  /** Facts that came too late to count: dated before the prune horizon, or for a retired hold. */
  readonly lateFacts: number;
  /** Distinct facts refused because their hold already had `MAX_FACTS_PER_HOLD`. */
  readonly refusedFacts: number;
  /** Last assigned output-event number: payment-findings.v1 consumers deduplicate on it. */
  readonly eventCount: number;
};

export type RetiredHold = { readonly paymentRef: string; readonly at: Instant };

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
  paymentsClock: null,
  chargingClock: null,
  tickedTo: null,
  prunedBefore: null,
  cappedBefore: null,
  attempts: [],
  sessions: [],
  holds: [],
  findings: [],
  retired: [],
  lateFacts: 0,
  refusedFacts: 0,
  eventCount: 0,
});

const PRUNE_STEP_MS = 60 * 60_000;

const later = (a: Instant | null, b: Instant): Instant => (a === null || b > a ? b : a);

/** A prune boundary has moved a step since the last prune (or none has run). */
const stepped = (now: number, last: Instant | null): boolean => last === null || now - last >= PRUNE_STEP_MS;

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
        const late =
          (s.prunedBefore !== null && f.at < s.prunedBefore) ||
          s.retired.some((r) => r.paymentRef === f.paymentRef);
        if (late) return { ...s, lateFacts: s.lateFacts + 1 };
        return {
          ...s,
          watermark: later(s.watermark, f.at),
          paymentsClock: later(s.paymentsClock, f.at),
          holds: [...s.holds, newHold(f)],
        };
      }
      const held = s.holds[i] as Hold;
      const added = addFact(held, f);
      if (added === null) return s; // a duplicate
      if (held.facts.length >= MAX_FACTS_PER_HOLD) return { ...s, refusedFacts: s.refusedFacts + 1 };
      const holds = [...s.holds];
      holds[i] = added;
      return {
        ...s,
        watermark: later(s.watermark, f.at),
        paymentsClock: later(s.paymentsClock, f.at),
        holds,
      };
    }
    case 'Attempt': {
      if (input.seq <= s.lastAttemptSeq) return s;
      const a = input.attempt;
      return {
        ...s,
        lastAttemptSeq: input.seq,
        watermark: later(s.watermark, input.at),
        chargingClock: later(s.chargingClock, input.at),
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
        chargingClock: later(s.chargingClock, input.at),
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
  const now = auditClockOf(s);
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
    if (pending(hold, deadline)) {
      const i = holds.indexOf(hold);
      holds[i] = { ...hold, checkedDeadline: deadline };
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
    const answer = next ?? withdrawal(hold, match, deadline, prev.kind, p);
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
 * The clock pruning follows: the slower of the payments and charging clocks, so a consumer that lags
 * the other never finds what it needed gone. Every hold has an attempt, but most attempts have no
 * hold: holds with no attempt seen yet wait (null: only the cap prunes), while a station without
 * card payments prunes by its attempts alone.
 */
const pruneClockOf = (s: StationPayments): Instant | null => {
  const { paymentsClock: pay, chargingClock: charging } = s;
  if (charging === null || pay === null) return charging;
  return Math.min(pay, charging) as Instant;
};

/**
 * Prunes behind the slower input's event-time clock (never the tick), in steps, without changing any
 * answer, and never further behind the latest event time than the hard cap. The horizon and the cap
 * each step on their own, and the horizon never moves back. A hold stays while it moved money within the retention, or has an `Open` finding, or has a
 * deadline it hasn't been checked against, up to the hard cap; and with it every hold placed before
 * it on its attempt, which its answer reads (the first hold proves a `DoubleHold`). An attempt stays
 * while a kept hold matches it or a hold dated after the horizon still could; a session while a kept
 * attempt uses it. A hold that leaves is retired: a fact for it later counts as late.
 */
const prune = (s: StationPayments, p: PaymentPolicy): StationPayments => {
  const clock = s.watermark;
  if (clock === null) return s;
  const cap = (clock - p.maxRetentionMs) as Instant;
  const slower = pruneClockOf(s);
  const behind = slower === null ? cap : Math.max(slower - p.retentionMs, cap);
  // Never back: the slower clock drops when a station's first card payment lags its attempts, and a
  // fact dated before an earlier horizon already counts as late.
  const horizon = (s.prunedBefore === null ? behind : Math.max(behind, s.prunedBefore)) as Instant;
  // Each boundary steps on its own: an input that stops holds the horizon, never the hard cap.
  if (!stepped(horizon, s.prunedBefore) && !stepped(cap, s.cappedBefore)) return s;
  const open = new Set(s.findings.filter((f) => f.status === 'Open').map((f) => f.paymentRef));
  const checked = checkAll(s, p);
  const keep = ({ hold: h, deadline }: Checked) =>
    anchorOf(h) >= cap && (lastFactAt(h) >= horizon || open.has(h.paymentRef) || pending(h, deadline));
  const latest = new Map<string, Hold>();
  for (const c of checked) {
    if (c.match === null || !keep(c)) continue;
    const last = latest.get(c.match.attempt.attemptId);
    if (last === undefined || precedes(last, c.hold)) latest.set(c.match.attempt.attemptId, c.hold);
  }
  const stays = checked.filter((c) => {
    if (keep(c)) return true;
    const last = c.match === null ? undefined : latest.get(c.match.attempt.attemptId);
    return last !== undefined && precedes(c.hold, last);
  });
  const holds = stays.map((c) => c.hold);
  const kept = new Set(holds.map((h) => h.paymentRef));
  const matched = new Set(stays.flatMap((c) => (c.match === null ? [] : [c.match.attempt.attemptId])));
  const attempts = s.attempts.filter((a) => {
    if (matched.has(a.attemptId) || a.status === 'Open' || a.startedAt >= horizon - p.matchWindowMs)
      return true;
    // A hold placed after the horizon matches a decided attempt by EVSE while the driver still charged.
    const end = endOf(a, sessionOf(a, s.sessions));
    return end === null ? a.startedAt >= cap : end >= horizon;
  });
  const used = new Set(
    attempts.map((a) => sessionOf(a, s.sessions)?.sessionId).filter((x) => x !== undefined),
  );
  const sessions = s.sessions.filter((x) => used.has(x.sessionId) || (x.endedAt ?? x.startedAt) >= horizon);
  return {
    ...s,
    prunedBefore: horizon,
    cappedBefore: cap,
    holds,
    attempts,
    sessions,
    findings: s.findings.filter((f) => kept.has(f.paymentRef)),
    retired: [
      ...s.retired.filter((r) => r.at >= cap),
      ...s.holds.filter((h) => !kept.has(h.paymentRef)).map((h) => ({ paymentRef: h.paymentRef, at: clock })),
    ],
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

/** The earliest deadline a hold hasn't been checked against: when this station next needs a look. */
export const nextCheckAt = (s: StationPayments, p: PaymentPolicy): Instant | null => {
  let next: Instant | null = null;
  for (const { hold, deadline } of checkAll(s, p))
    if (pending(hold, deadline) && (next === null || deadline < next)) next = deadline;
  return next;
};

/** The station's event-time clock: the latest event time seen, never a tick. */
export const clockOf = (s: StationPayments): Instant | null => s.watermark;

/**
 * The time that decides what is due (spec §8): the later of the event-time clock and the last tick.
 * A quiet station's next tick goes on from here, so repeated ticks keep moving it.
 */
export const auditClockOf = (s: StationPayments): Instant | null =>
  s.tickedTo === null ? s.watermark : later(s.watermark, s.tickedTo);
