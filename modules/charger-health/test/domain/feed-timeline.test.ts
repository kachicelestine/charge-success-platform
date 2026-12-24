import type { Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyPublishedObservations,
  emptyFeedTimeline,
  type FeedTimeline,
  openParts,
  type PublishedObservation,
  STATUS_TIME_POLICY_V1,
  type StatusTimePolicy,
} from '../../src/domain/feed-timeline.ts';
import type { EvseDescription, PublishedStatus } from '../../src/domain/published-status.ts';
import { statusIntervals, summariseStatusTime } from '../../src/domain/status-time.ts';

const MIN = 60_000;
const T = Date.parse('2026-12-22T10:00:00.000Z');
const at = (min: number) => (T + min * MIN) as Instant;
const policy: StatusTimePolicy = { version: 'status-time@v1', carryMs: 30 * MIN };
const ocpi = (status: 'Available' | 'Charging' | 'OutOfOrder'): PublishedStatus => ({ kind: 'Ocpi', status });
const rapid: EvseDescription = { maxPowerKw: 150, accessHours: { kind: 'Always' } };

/** Given-When-Then helper: facts numbered in order, each at a minute after T. */
const facts = (
  ...steps: (readonly [number, ...DistributiveOmit<PublishedObservation, 'seq' | 'at'>[]])[]
) => {
  const out: PublishedObservation[] = [];
  for (const [min, ...xs] of steps)
    for (const x of xs) out.push({ ...x, seq: out.length + 1, at: at(min) } as PublishedObservation);
  return out;
};
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const run = (obs: readonly PublishedObservation[], from: FeedTimeline = emptyFeedTimeline('uk-1', policy)) =>
  applyPublishedObservations(from, obs, policy);

const seen = (evseKey: string, status: PublishedStatus) => ({
  kind: 'StatusPublished' as const,
  evseKey,
  status,
});
const described = (evseKey: string, description: EvseDescription) => ({
  kind: 'EvseDescribed' as const,
  evseKey,
  description,
});
const read = (complete = true) => ({ kind: 'FeedRead' as const, complete });

describe('FeedTimeline', () => {
  it('opens one segment at first sight, with the description that arrives in the same poll', () => {
    const r = run(facts([0, seen('A', ocpi('Available')), described('A', rapid), read()]));
    expect(r.segments).toEqual([]);
    expect(r.state.evses['A']).toEqual({ status: ocpi('Available'), description: rapid, since: at(0) });
    expect(r.state).toMatchObject({ lastSeq: 3, clock: at(0), coveredSince: at(0), coverageUntil: at(30) });
  });

  it('closes a segment when the status changes, at the poll that saw the change', () => {
    const r = run(
      facts(
        [0, seen('A', ocpi('Available')), described('A', rapid), read()],
        [5, read()],
        [10, seen('A', ocpi('OutOfOrder')), read()],
      ),
    );
    expect(r.segments).toEqual([
      { evseKey: 'A', from: at(0), to: at(10), status: ocpi('Available'), description: rapid },
    ]);
    expect(r.state.evses['A']?.since).toBe(at(10));
  });

  it('a new description splits the segment; the same one again changes nothing', () => {
    const slow: EvseDescription = { maxPowerKw: 22, accessHours: { kind: 'Always' } };
    const r = run(
      facts(
        [0, seen('A', ocpi('Available')), described('A', rapid), read()],
        [5, described('A', { maxPowerKw: 150, accessHours: { kind: 'Always' } }), read()],
        [9, described('A', slow), read()],
      ),
    );
    expect(r.segments).toEqual([
      { evseKey: 'A', from: at(0), to: at(9), status: ocpi('Available'), description: rapid },
    ]);
    expect(r.state.evses['A']?.description).toEqual(slow);
  });

  it('keeps coverage across complete reads within the carry, and ends it at the carry otherwise', () => {
    const r = run(
      facts([0, read()], [30, read()], [45, read()], [120, read()], [125, read(false)], [200, read()]),
    );
    // 0 → 30 is exactly the carry (still covered); 45 + 30 = 75 ends it; 120 starts again; the partial
    // read at 125 vouches for nothing, so 120 + 30 = 150 ends it when time passes it (at 200).
    expect(r.coverage).toEqual([
      { from: at(0), to: at(75) },
      { from: at(120), to: at(150) },
    ]);
    expect(r.state).toMatchObject({ coveredSince: at(200), coverageUntil: at(230) });
  });

  it('ends a segment when the EVSE leaves the feed, and starts a new one when it returns', () => {
    const r = run(
      facts(
        [0, seen('A', ocpi('Charging')), read()],
        [5, { kind: 'EvseWithdrawn', evseKey: 'A' }, read()],
        [20, seen('A', ocpi('Charging')), read()],
      ),
    );
    expect(r.segments).toEqual([
      { evseKey: 'A', from: at(0), to: at(5), status: ocpi('Charging'), description: null },
    ]);
    expect(r.state.evses['A']?.since).toBe(at(20));
  });

  it('applies each fact once, and counts a jump in the sequence as a gap', () => {
    const first = run(facts([0, seen('A', ocpi('Available')), read()]));
    const again = applyPublishedObservations(
      first.state,
      facts([0, seen('A', ocpi('Available')), read()]),
      policy,
    );
    expect(again.state).toBe(first.state);
    expect([first.applied, again.applied]).toEqual([2, 0]);

    const jump = applyPublishedObservations(
      first.state,
      [{ seq: 5, at: at(10), kind: 'StatusPublished', evseKey: 'A', status: ocpi('OutOfOrder') }],
      policy,
    );
    expect(jump.state).toMatchObject({ lastSeq: 5, gaps: 1 });
    expect(jump.applied).toBe(1);
  });

  it('never runs time backwards: a fact stamped before the clock applies at the clock', () => {
    const r = run([
      { seq: 1, at: at(10), kind: 'StatusPublished', evseKey: 'A', status: ocpi('Available') },
      { seq: 2, at: at(4), kind: 'StatusPublished', evseKey: 'A', status: ocpi('Charging') },
      { seq: 3, at: at(4), kind: 'FeedRead', complete: true },
    ]);
    expect(r.state.clock).toBe(at(10));
    expect(r.state.evses['A']).toMatchObject({ status: ocpi('Charging'), since: at(10) });
    expect(r.segments).toEqual([]);
  });

  it('closes open parts at the clock, and open coverage at its end when that comes first', () => {
    const { state } = run(facts([0, seen('A', ocpi('Available')), read()], [50, read(false)]));
    expect(openParts(state)).toEqual({
      segments: [{ evseKey: 'A', from: at(0), to: at(50), status: ocpi('Available'), description: null }],
      coverage: [],
    });
    const { state: fresh } = run(facts([0, seen('A', ocpi('Available')), read()], [10, read(false)]));
    expect(openParts(fresh).coverage).toEqual([{ from: at(0), to: at(10) }]);
  });

  it('refuses to mix policies', () => {
    const other = { ...STATUS_TIME_POLICY_V1, version: 'status-time@v2' };
    expect(() => applyPublishedObservations(emptyFeedTimeline('uk-1', policy), [], other)).toThrow(
      /status-time@v1/,
    );
  });
});

describe('status time', () => {
  it('splits a segment by coverage within the window: observed time keeps its status', () => {
    const segment = { evseKey: 'A', from: at(0), to: at(100), status: ocpi('Available'), description: rapid };
    const intervals = statusIntervals(
      [segment],
      [
        { from: at(40), to: at(60) },
        { from: at(-10), to: at(20) },
        { from: at(50), to: at(70) },
      ],
      { from: at(10), to: at(90) },
    );
    expect(intervals.map((i) => [(i.from - T) / MIN, (i.to - T) / MIN, i.status?.kind ?? null])).toEqual([
      [10, 20, 'Ocpi'],
      [20, 40, null],
      [40, 70, 'Ocpi'],
      [70, 90, null],
    ]);
    expect(summariseStatusTime(intervals)).toEqual({
      observedMs: { Available: 40 * MIN },
      unobservedMs: 40 * MIN,
      evses: 1,
    });
  });

  it('every millisecond of published time in the window lands in exactly one interval', async () => {
    const span = fc.tuple(fc.integer({ min: 0, max: 500 }), fc.integer({ min: 1, max: 200 }));
    await fc.assert(
      fc.property(
        fc.array(span, { maxLength: 8 }),
        fc.array(span, { maxLength: 8 }),
        span,
        (segs, covs, win) => {
          const w = { from: at(win[0]), to: at(win[0] + win[1]) };
          const segments = segs.map(([a, len], i) => ({
            evseKey: `E${i}`,
            from: at(a),
            to: at(a + len),
            status: ocpi('Available'),
            description: null,
          }));
          const intervals = statusIntervals(
            segments,
            covs.map(([a, len]) => ({ from: at(a), to: at(a + len) })),
            w,
          );
          for (const s of segments) {
            const mine = intervals.filter((i) => i.evseKey === s.evseKey);
            const inside = Math.max(0, Math.min(s.to, w.to) - Math.max(s.from, w.from));
            expect(mine.reduce((n, i) => n + (i.to - i.from), 0)).toBe(inside);
            for (let k = 1; k < mine.length; k++) expect(mine[k]?.from).toBe(mine[k - 1]?.to);
            for (const i of mine) expect(i.to).toBeGreaterThan(i.from);
          }
        },
      ),
    );
  });
});
