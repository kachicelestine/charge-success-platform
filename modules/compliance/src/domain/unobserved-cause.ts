import type { Instant } from '@csp/shared-kernel';
import type { StatusInterval, TimeWindow } from './status-time.ts';

/**
 * Why a poll did or didn't read the feed, as open-data-ingestion records it, taken as it is
 * (Conformist): `Ok` complete; `NotReached` never left the collector's network; `Refused` the feed
 * answered with an error or an unusable body; `Uncertain` a timeout or dropped connection.
 */
export type PollCause = 'Ok' | 'NotReached' | 'Refused' | 'Uncertain';
export type PollAttempt = {
  readonly at: Instant;
  readonly cause: PollCause;
  /** While the collector was backing off after this poll, the latest its next poll was due. */
  readonly backoffUntil?: Instant | null;
};

/**
 * Whose doing an unobserved instant was. `NotPolled` and `NotReached` are ours (the collector was
 * off, asleep or offline); `Refused` is the feed's. `BackingOff`: nothing was polled because the
 * collector was waiting on purpose after failures, so whether the feed had recovered is unknown;
 * with `Unclear`, it is time the evidence can't settle. Spec: `docs/specs/open-data-quality.md`.
 */
export type UnobservedCause = 'NotPolled' | 'BackingOff' | 'NotReached' | 'Refused' | 'Unclear';

export type UnobservedCausePolicy = { readonly version: 'unobserved-cause@v1' };
export const UNOBSERVED_CAUSE_V1: UnobservedCausePolicy = { version: 'unobserved-cause@v1' };

/** The part of an interval a rule pack counts, clipped to the window: `[]` when it counts none. */
export type AssessedParts = (i: StatusInterval, window: TimeWindow) => readonly TimeWindow[];

export type UnobservedByCause = {
  readonly policy: UnobservedCausePolicy['version'];
  /** EVSE-milliseconds of the pack's unobserved time, by cause; they add up to the pack's figure. */
  readonly timeMs: {
    readonly notPolled: number;
    readonly backingOff: number;
    readonly notReached: number;
    readonly refused: number;
    readonly unclear: number;
  };
};

type Counts = Record<PollCause, number>;
type Piece = { readonly from: number; readonly to: number; readonly cause: UnobservedCause };

/**
 * The polls that could have made instant `u` observed are those in (u − carry, u]: a complete read
 * at `t` covers [t, t + carry). The feed is blamed only when every one of them was refused.
 */
export const causeOf = (c: Counts): UnobservedCause => {
  const total = c.Ok + c.NotReached + c.Refused + c.Uncertain;
  if (total === 0) return 'NotPolled';
  if (c.NotReached === total) return 'NotReached';
  if (c.Refused === total) return 'Refused';
  return 'Unclear';
};

/**
 * The cause of every instant, as sorted, disjoint pieces; time between pieces is `NotPolled`. With
 * no poll in reach, the collector's schedule decides: until a poll's `backoffUntil` (or the next
 * poll, if sooner) the collector was waiting on purpose, so the gap is `BackingOff`; after it, the
 * collector should have polled and didn't, so the gap is ours.
 */
const causeTimeline = (attempts: readonly PollAttempt[], carryMs: number): Piece[] => {
  type Edge = readonly [number, PollCause | 'Waiting', 1 | -1];
  const sorted = [...attempts].sort((a, b) => a.at - b.at);
  const edges: Edge[] = [];
  for (const [k, a] of sorted.entries()) {
    edges.push([a.at, a.cause, 1], [a.at + carryMs, a.cause, -1]);
    const until = Math.min(a.backoffUntil ?? a.at, sorted[k + 1]?.at ?? Number.POSITIVE_INFINITY);
    if (until > a.at) edges.push([a.at, 'Waiting', 1], [until, 'Waiting', -1]);
  }
  edges.sort((x, y) => x[0] - y[0]);
  const counts: Counts = { Ok: 0, NotReached: 0, Refused: 0, Uncertain: 0 };
  let waiting = 0;
  const out: Piece[] = [];
  let i = 0;
  while (i < edges.length) {
    const t = (edges[i] as Edge)[0];
    for (; i < edges.length && (edges[i] as Edge)[0] === t; i++) {
      const [, cause, d] = edges[i] as Edge;
      if (cause === 'Waiting') waiting += d;
      else counts[cause] += d;
    }
    const next = i < edges.length ? (edges[i] as Edge)[0] : t;
    let cause = causeOf(counts);
    if (cause === 'NotPolled' && waiting > 0) cause = 'BackingOff';
    if (next <= t || cause === 'NotPolled') continue;
    const last = out.at(-1);
    if (last !== undefined && last.to === t && last.cause === cause)
      out[out.length - 1] = { ...last, to: next };
    else out.push({ from: t, to: next, cause });
  }
  return out;
};

/** Index of the first piece ending after `t`. */
const firstEndingAfter = (pieces: readonly Piece[], t: number): number => {
  let lo = 0;
  let hi = pieces.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((pieces[mid] as Piece).to <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/**
 * Pure: splits a pack's unobserved time by cause. `parts` must be the pack's own reading of an
 * interval, so the four causes add up to the pack's `unobserved`; `carryMs` must be the status-time
 * policy's, because that is how long a complete read made the feed observed. `attempts` should cover
 * (window.from − carryMs, window.to); a missing attempt reads as not polled, which blames us.
 */
export const unobservedByCause = (
  intervals: readonly StatusInterval[],
  attempts: readonly PollAttempt[],
  window: TimeWindow,
  parts: AssessedParts,
  carryMs: number,
  policy: UnobservedCausePolicy = UNOBSERVED_CAUSE_V1,
): UnobservedByCause => {
  const t = { notPolled: 0, backingOff: 0, notReached: 0, refused: 0, unclear: 0 };
  const add = (cause: UnobservedCause, ms: number): void => {
    if (cause === 'NotPolled') t.notPolled += ms;
    else if (cause === 'BackingOff') t.backingOff += ms;
    else if (cause === 'NotReached') t.notReached += ms;
    else if (cause === 'Refused') t.refused += ms;
    else t.unclear += ms;
  };
  const pieces = causeTimeline(attempts, carryMs);
  for (const i of intervals) {
    if (i.status !== null) continue;
    for (const p of parts(i, window)) {
      let cursor: number = p.from;
      for (let k = firstEndingAfter(pieces, p.from); k < pieces.length && cursor < p.to; k++) {
        const piece = pieces[k] as Piece;
        if (piece.from >= p.to) break;
        if (piece.from > cursor) add('NotPolled', piece.from - cursor);
        const end = Math.min(p.to, piece.to);
        add(piece.cause, end - Math.max(cursor, piece.from));
        cursor = end;
      }
      if (cursor < p.to) add('NotPolled', p.to - cursor);
    }
  }
  return { policy: policy.version, timeMs: t };
};
