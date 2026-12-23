import {
  decide,
  type EvseReport,
  emptyFeedSnapshot,
  evolve,
  evseKeyOf,
  FeedId,
  type FeedSnapshot,
  type Poll,
  toPublishedStatus,
  toStatusObservation,
} from '@csp/open-data-ingestion';
import type { Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';

export const MIN = 60_000;
export const T0 = Date.parse('2026-12-21T23:00:00.000Z');

/** One EVSE as a poll reads it: a status word as the feed spells it, and its rated power. */
export type SeenEvse = { readonly key: string; readonly status: string; readonly kw: number };
export type ScriptedPoll = {
  /** Minutes after the previous poll (after T0 for the first). */
  readonly gapMin: number;
  readonly outcome: 'Complete' | 'Partial' | 'Failed';
  readonly seen: readonly SeenEvse[];
};

const KEYS = ['a', 'b', 'c'] as const;
/** OCPI spellings the decider accepts, plus a value outside OCPI that it keeps unrecognised. */
const WORDS = [
  'AVAILABLE',
  'CHARGING',
  'OUTOFORDER',
  'INOPERATIVE',
  'UNKNOWN',
  'BLOCKED',
  'WORKING',
] as const;

export const scriptedPolls = (maxPolls = 30): fc.Arbitrary<ScriptedPoll[]> =>
  fc.array(
    fc.record({
      gapMin: fc.integer({ min: 1, max: 90 }),
      outcome: fc.constantFrom('Complete', 'Complete', 'Complete', 'Partial', 'Failed'),
      seen: fc.subarray([...KEYS]).chain((keys) =>
        fc.tuple(
          ...keys.map((key) =>
            fc.record({
              key: fc.constant(key),
              status: fc.constantFrom(...WORDS),
              kw: fc.constantFrom(50, 150),
            }),
          ),
        ),
      ),
    }),
    { minLength: 1, maxLength: maxPolls },
  );

export const pollTimes = (polls: readonly ScriptedPoll[]): number[] => {
  let t = T0;
  return polls.map((p) => {
    t += p.gapMin * MIN;
    return t;
  });
};

const reportOf = (e: SeenEvse): EvseReport => ({
  evseKey: evseKeyOf('L', e.key),
  status: toPublishedStatus(e.status),
  reportedAt: null,
  timestampProblem: 'Missing',
  description: { maxPowerKw: e.kw, accessHours: { kind: 'Always' } },
});

/**
 * The feed's facts as `status-observations.v1` messages, produced by open-data-ingestion's own
 * decider and integration-event mapper: the same path the collector and its relay take.
 */
export const feedMessages = (feedId: string, polls: readonly ScriptedPoll[]) => {
  const id = FeedId.of(feedId);
  if (!id.ok) throw new Error(`bad feed id ${feedId}`);
  let snapshot: FeedSnapshot = emptyFeedSnapshot(id.value);
  const times = pollTimes(polls);
  const messages: { key: string; value: string }[] = [];
  polls.forEach((p, i) => {
    const content = { reports: p.seen.map(reportOf), rejected: [], nonStandardEnvelope: null };
    const poll: Poll = {
      polledAt: times[i] as Instant,
      durationMs: 1_000,
      outcome:
        p.outcome === 'Failed'
          ? { kind: 'Failed', failure: 'Network' }
          : p.outcome === 'Partial'
            ? { kind: 'Partial', failure: 'Incomplete', ...content }
            : { kind: 'Complete', ...content },
    };
    const events = decide(snapshot, poll);
    snapshot = evolve(snapshot, events);
    for (const e of events) messages.push({ key: feedId, value: JSON.stringify(toStatusObservation(e)) });
  });
  return messages;
};

const labelOf = (word: string): string => {
  const s = toPublishedStatus(word);
  return s.kind === 'Ocpi' ? s.status : `?${s.raw}`;
};

/**
 * The reference model, minute by minute and straight from the polls, sharing no code with the
 * timeline: an EVSE is published from the poll that first shows it until a complete poll leaves it
 * out; its status is the one in the newest poll that showed it; a minute is observed when a
 * complete poll happened less than `carryMin` before it. Counts up to the last poll.
 */
export const oracleStatusTime = (polls: readonly ScriptedPoll[], carryMin: number) => {
  const times = pollTimes(polls).map((t) => (t - T0) / MIN);
  const observedMs: Record<string, number> = {};
  let unobservedMs = 0;
  const last = times.at(-1) ?? 0;
  for (let m = times[0] ?? 0; m < last; m++) {
    let lastComplete: number | null = null;
    const status = new Map<string, string | null>();
    for (let i = 0; i < polls.length && (times[i] as number) <= m; i++) {
      const p = polls[i] as ScriptedPoll;
      if (p.outcome === 'Failed') continue;
      if (p.outcome === 'Complete') {
        lastComplete = times[i] as number;
        for (const k of KEYS) if (!p.seen.some((e) => e.key === k)) status.set(k, null);
      }
      for (const e of p.seen) status.set(e.key, labelOf(e.status));
    }
    const covered = lastComplete !== null && m - lastComplete < carryMin;
    for (const label of status.values()) {
      if (label === null) continue;
      if (covered) observedMs[label] = (observedMs[label] ?? 0) + MIN;
      else unobservedMs += MIN;
    }
  }
  return { observedMs, unobservedMs, from: T0 + (times[0] ?? 0) * MIN, to: T0 + last * MIN };
};
