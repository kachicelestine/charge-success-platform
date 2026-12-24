import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyPoll,
  decide,
  type EvseReport,
  emptyFeedSnapshot,
  evolve,
  evseKeyOf,
  type FeedEvent,
  type FeedSnapshot,
  type Poll,
  type PollOutcome,
  replayFeed,
} from '../../src/domain/feed-snapshot.ts';
import { toPublishedStatus } from '../../src/domain/published-status.ts';
import { at, complete, FEED, MIN, poll, RAPID, report, T0 } from '../support.ts';

const run = (
  polls: readonly Poll[],
): { state: FeedSnapshot; events: FeedEvent[]; perPoll: FeedEvent[][] } => {
  let state = emptyFeedSnapshot(FEED);
  const events: FeedEvent[] = [];
  const perPoll: FeedEvent[][] = [];
  for (const p of polls) {
    const r = applyPoll(state, p);
    state = r.state;
    events.push(...r.events);
    perPoll.push([...r.events]);
  }
  return { state, events, perPoll };
};
const types = (es: readonly FeedEvent[]) => es.map((e) => e.type);
const issues = (es: readonly FeedEvent[]) =>
  es.flatMap((e) => (e.type === 'DataQualityIssueFound' ? [e.issue.kind] : []));

describe('FeedSnapshot', () => {
  it('first sight of an EVSE records its status and description, then the poll; seq is gap-free from 1', () => {
    const { events, state } = run([poll(T0, complete([report('B', 'CHARGING'), report('A', 'AVAILABLE')]))]);
    expect(types(events)).toEqual([
      'EvseStatusObserved',
      'EvseDescribed',
      'EvseStatusObserved',
      'EvseDescribed',
      'FeedPolled',
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    // EVSEs are processed in key order, so the same poll always gives the same facts.
    expect(events[0]).toMatchObject({
      evseKey: 'LOC/A',
      status: { kind: 'Ocpi', status: 'Available' },
      previous: null,
    });
    expect(state.seq).toBe(5);
    expect(state.polls).toBe(1);
  });

  it('a repeat of the same poll records only that the poll happened', () => {
    const p = complete([report('A', 'AVAILABLE'), report('B', 'WORKING', null)]);
    const { perPoll } = run([poll(T0, p), poll(T0 + 5 * MIN, p)]);
    expect(types(perPoll[1] ?? [])).toEqual(['FeedPolled']);
  });

  it('a status change is one fact naming the previous status', () => {
    const { perPoll } = run([
      poll(T0, complete([report('A', 'AVAILABLE', T0 - MIN)])),
      poll(T0 + 5 * MIN, complete([report('A', 'OUTOFORDER', T0 + 2 * MIN)])),
    ]);
    expect(perPoll[1]?.[0]).toMatchObject({
      type: 'EvseStatusObserved',
      status: { kind: 'Ocpi', status: 'OutOfOrder' },
      previous: { kind: 'Ocpi', status: 'Available' },
      reportedAt: T0 + 2 * MIN,
    });
    expect(types(perPoll[1] ?? [])).toEqual(['EvseStatusObserved', 'FeedPolled']);
  });

  it('keeps a non-OCPI status as unrecognised and reports each such value once per feed', () => {
    const p = complete([report('A', 'WORKING'), report('B', 'WORKING'), report('C', 'FAULTED')]);
    const { perPoll, state } = run([
      poll(T0, p),
      poll(T0 + 5 * MIN, complete([...(p.kind === 'Complete' ? p.reports : []), report('D', 'WORKING')])),
    ]);
    expect(perPoll[0]?.filter((e) => e.type === 'DataQualityIssueFound')).toEqual([
      expect.objectContaining({ evseKey: null, issue: { kind: 'NonStandardStatus', raw: 'WORKING' } }),
      expect.objectContaining({ evseKey: null, issue: { kind: 'NonStandardStatus', raw: 'FAULTED' } }),
    ]);
    expect(issues(perPoll[1] ?? [])).toEqual([]);
    expect(state.evses['LOC/A']?.status).toEqual({ kind: 'Unrecognised', raw: 'WORKING' });
  });

  it('an EVSE vanishes only after a complete poll', () => {
    const both = complete([report('A', 'AVAILABLE'), report('B', 'CHARGING')]);
    const onlyA = [report('A', 'AVAILABLE')];
    const partial: PollOutcome = {
      kind: 'Partial',
      failure: 'Http: HTTP 500',
      reports: onlyA,
      rejected: [],
      nonStandardEnvelope: null,
    };
    const { perPoll, state } = run([
      poll(T0, both),
      poll(T0 + 5 * MIN, partial),
      poll(T0 + 10 * MIN, { kind: 'Failed', failure: 'Timeout: no response' }),
      poll(T0 + 15 * MIN, complete(onlyA)),
    ]);
    expect(types(perPoll[1] ?? [])).toEqual(['FeedPolled']);
    expect(types(perPoll[2] ?? [])).toEqual(['FeedPolled']);
    expect(perPoll[3]?.[0]).toMatchObject({
      type: 'EvseVanished',
      evseKey: 'LOC/B',
      lastStatus: { kind: 'Ocpi', status: 'Charging' },
    });
    expect(Object.keys(state.evses)).toEqual(['LOC/A']);
  });

  it('an EVSE that vanishes and comes back keeps the issues already reported for it', () => {
    const noTimestamp = report('A', 'AVAILABLE', null);
    const { perPoll, state } = run([
      poll(T0, complete([noTimestamp, report('B', 'CHARGING')])),
      poll(T0 + 5 * MIN, complete([report('B', 'CHARGING')])),
      poll(T0 + 10 * MIN, complete([noTimestamp, report('B', 'CHARGING')])),
    ]);
    expect(issues(perPoll[0] ?? [])).toEqual(['MissingTimestamp']);
    expect(types(perPoll[1] ?? [])).toEqual(['EvseVanished', 'FeedPolled']);
    expect(state.retiredFlags).toEqual({});
    // It is back: a status fact, but no second MissingTimestamp.
    expect(types(perPoll[2] ?? [])).toEqual(['EvseStatusObserved', 'EvseDescribed', 'FeedPolled']);
    expect(state.evses['LOC/A']?.flags).toEqual(['timestamp:missing']);
  });

  it('keys an EVSE so that different location and uid pairs never collide', () => {
    expect(evseKeyOf('A/B', 'C')).not.toBe(evseKeyOf('A', 'B/C'));
    expect(evseKeyOf('50%', 'x')).not.toBe(evseKeyOf('50%25', 'x'));
    expect(evseKeyOf('LOC-1', 'GB*ABC*E1')).toBe('LOC-1/GB*ABC*E1');
  });

  it('counts polls that did not complete and keeps the last Retry-After, for the schedule', () => {
    const limited = (at: number): Poll => ({
      ...poll(at, { kind: 'Failed', failure: 'RateLimited: HTTP 429' }),
      retryAfterMs: 600_000,
    });
    const { perPoll, state } = run([
      poll(T0, complete([report('A', 'AVAILABLE')])),
      limited(T0 + 5 * MIN),
      limited(T0 + 20 * MIN),
    ]);
    expect(perPoll[1]?.at(-1)).toMatchObject({ type: 'FeedPolled', retryAfterMs: 600_000 });
    expect(state).toMatchObject({ consecutiveFailures: 2, retryAfterMs: 600_000, lastPollDurationMs: 1_000 });
    const after = applyPoll(state, poll(T0 + 40 * MIN, complete([report('A', 'AVAILABLE')]))).state;
    expect(after).toMatchObject({ consecutiveFailures: 0, retryAfterMs: null });
  });

  it('a failed poll records the failure and changes nothing else', () => {
    const { perPoll, state } = run([
      poll(T0, complete([report('A', 'AVAILABLE')])),
      poll(T0 + 5 * MIN, { kind: 'Failed', failure: 'RateLimited: HTTP 429' }, 120),
    ]);
    expect(perPoll[1]).toEqual([
      expect.objectContaining({
        type: 'FeedPolled',
        outcome: 'Failed',
        failure: 'RateLimited: HTTP 429',
        durationMs: 120,
        evses: 0,
        freshness: null,
      }),
    ]);
    expect(Object.keys(state.evses)).toEqual(['LOC/A']);
  });

  it('flags a status change whose timestamp went backwards or did not move', () => {
    const { perPoll } = run([
      poll(T0, complete([report('A', 'AVAILABLE', T0 - MIN), report('B', 'AVAILABLE', T0 - MIN)])),
      poll(
        T0 + 5 * MIN,
        complete([report('A', 'CHARGING', T0 - 2 * MIN), report('B', 'CHARGING', T0 - MIN)]),
      ),
    ]);
    expect(issues(perPoll[1] ?? [])).toEqual(['TimestampWentBackwards', 'StatusChangedWithoutNewTimestamp']);
  });

  it('flags a timestamp in the future beyond the tolerance, once', () => {
    const p = complete([report('A', 'AVAILABLE', T0 + 6 * MIN), report('B', 'AVAILABLE', T0 + 4 * MIN)]);
    const { perPoll } = run([poll(T0, p), poll(T0 + MIN, p)]);
    expect(perPoll[0]?.filter((e) => e.type === 'DataQualityIssueFound')).toEqual([
      expect.objectContaining({
        evseKey: 'LOC/A',
        issue: { kind: 'TimestampInFuture', reportedAt: T0 + 6 * MIN },
      }),
    ]);
    expect(issues(perPoll[1] ?? [])).toEqual([]);
  });

  it('a duplicated EVSE is reported once and the first copy in feed order wins', () => {
    const p = complete([report('A', 'CHARGING'), report('A', 'AVAILABLE'), report('A', 'OUTOFORDER')]);
    const { perPoll, state } = run([poll(T0, p), poll(T0 + MIN, p)]);
    expect(issues(perPoll[0] ?? [])).toEqual(['DuplicateEvse']);
    expect(issues(perPoll[1] ?? [])).toEqual([]);
    expect(state.evses['LOC/A']?.status).toEqual({ kind: 'Ocpi', status: 'Charging' });
  });

  it('reports a non-standard envelope and each malformed record once per feed', () => {
    const p = complete([report('A', 'AVAILABLE')], {
      nonStandardEnvelope: 'data without status_code',
      rejected: [{ ref: 'L9/#0', reason: 'evse has no uid' }],
    });
    const { perPoll } = run([poll(T0, p), poll(T0 + MIN, p)]);
    expect(issues(perPoll[0] ?? [])).toEqual(['NonStandardEnvelope', 'MalformedRecord']);
    expect(issues(perPoll[1] ?? [])).toEqual([]);
    expect(perPoll[1]?.at(-1)).toMatchObject({ type: 'FeedPolled', rejected: 1 });
  });

  it('a new description is recorded; the same one in a different order is not', () => {
    const weekly = (periods: { weekday: number; begin: string; end: string }[]) => ({
      maxPowerKw: 7,
      accessHours: { kind: 'Weekly' as const, periods },
    });
    const mon = { weekday: 1, begin: '08:00', end: '18:00' };
    const tue = { weekday: 2, begin: '08:00', end: '18:00' };
    const { perPoll } = run([
      poll(T0, complete([report('A', 'AVAILABLE', T0, weekly([mon, tue]))])),
      poll(T0 + MIN, complete([report('A', 'AVAILABLE', T0, weekly([tue, mon]))])),
      poll(T0 + 2 * MIN, complete([report('A', 'AVAILABLE', T0, RAPID)])),
    ]);
    expect(types(perPoll[1] ?? [])).toEqual(['FeedPolled']);
    expect(types(perPoll[2] ?? [])).toEqual(['EvseDescribed', 'FeedPolled']);
  });

  it('measures freshness from the feed’s own timestamps', () => {
    const { events } = run([
      poll(
        T0,
        complete([
          report('A', 'AVAILABLE', T0 - 10 * MIN),
          report('B', 'AVAILABLE', T0 - 30 * MIN),
          report('C', 'AVAILABLE', T0 - 2 * 86_400_000),
          report('D', 'AVAILABLE', null),
        ]),
      ),
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'FeedPolled',
      freshness: { medianAgeMinutes: 30, olderThanADay: 1, withoutTimestamp: 1 },
    });
  });

  it('evolve ignores facts at or below the high-water mark, so a replayed log changes nothing', () => {
    const { events, state } = run([
      poll(T0, complete([report('A', 'AVAILABLE')])),
      poll(T0 + MIN, complete([report('A', 'CHARGING')])),
    ]);
    expect(evolve(state, events)).toEqual(state);
    expect(evolve(evolve(emptyFeedSnapshot(FEED), events), events)).toEqual(state);
  });

  it('decide never mutates the state it reads', () => {
    const { state } = run([poll(T0, complete([report('A', 'AVAILABLE')]))]);
    const frozen = structuredClone(state);
    decide(state, poll(T0 + MIN, complete([report('B', 'CHARGING')])));
    expect(state).toEqual(frozen);
  });
});

// ---- properties over generated poll sequences ----

const KEYS = ['A', 'B', 'C', 'D', 'E'];
const STATUSES = ['AVAILABLE', 'CHARGING', 'OUTOFORDER', 'INOPERATIVE', 'UNKNOWN', 'WORKING', 'Available'];

const reportArb: fc.Arbitrary<EvseReport> = fc
  .record({
    key: fc.constantFrom(...KEYS),
    status: fc.constantFrom(...STATUSES),
    ageMin: fc.option(fc.integer({ min: -20, max: 3000 }), { nil: null }),
    kw: fc.constantFrom(null, 7, 50, 150),
    always: fc.boolean(),
  })
  .map(({ key, status, ageMin, kw, always }) => ({
    evseKey: evseKeyOf('LOC', key),
    status: toPublishedStatus(status),
    // Ages are relative to T0 so timestamps sometimes go backwards between polls.
    reportedAt: ageMin === null ? null : at(T0 - ageMin * MIN),
    timestampProblem: ageMin === null ? ('Missing' as const) : null,
    description: {
      maxPowerKw: kw,
      accessHours: always ? { kind: 'Always' as const } : { kind: 'NotPublished' as const },
    },
  }));

const outcomeArb: fc.Arbitrary<PollOutcome> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .record({ reports: fc.array(reportArb, { maxLength: 8 }), envelope: fc.boolean(), bad: fc.boolean() })
      .map(
        ({ reports, envelope, bad }): PollOutcome => ({
          kind: 'Complete',
          reports,
          rejected: bad ? [{ ref: 'L1/#0', reason: 'evse has no uid' }] : [],
          nonStandardEnvelope: envelope ? 'bare array, no OCPI envelope' : null,
        }),
      ),
  },
  {
    weight: 2,
    arbitrary: fc.array(reportArb, { maxLength: 8 }).map(
      (reports): PollOutcome => ({
        kind: 'Partial',
        failure: 'Http: HTTP 500',
        reports,
        rejected: [],
        nonStandardEnvelope: null,
      }),
    ),
  },
  { weight: 1, arbitrary: fc.constant<PollOutcome>({ kind: 'Failed', failure: 'Timeout: no response' }) },
);

const pollsArb = fc
  .array(outcomeArb, { minLength: 1, maxLength: 12 })
  .map((outcomes) => outcomes.map((o, i) => poll(T0 + i * 5 * MIN, o)));

const RUNS = { numRuns: 200 };

describe('FeedSnapshot properties', () => {
  it('replaying the stored facts rebuilds exactly the live state', async () => {
    await fc.assert(
      fc.property(pollsArb, (polls) => {
        const { state, events } = run(polls);
        expect(replayFeed(FEED, events)).toEqual(state);
      }),
      RUNS,
    );
  });

  it('facts are numbered 1..n with no gap and no repeat, and every poll ends with FeedPolled', async () => {
    await fc.assert(
      fc.property(pollsArb, (polls) => {
        const { events, perPoll } = run(polls);
        expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
        for (const p of perPoll) expect(p.at(-1)?.type).toBe('FeedPolled');
        expect(events.filter((e) => e.type === 'FeedPolled')).toHaveLength(polls.length);
      }),
      RUNS,
    );
  });

  it('repeating a complete poll establishes nothing new', async () => {
    await fc.assert(
      fc.property(pollsArb, outcomeArb, (polls, last) => {
        if (last.kind !== 'Complete') return;
        const { perPoll } = run([...polls, poll(T0 + 100 * MIN, last), poll(T0 + 105 * MIN, last)]);
        expect(types(perPoll.at(-1) ?? [])).toEqual(['FeedPolled']);
      }),
      RUNS,
    );
  });

  it('a partial or failed poll never makes an EVSE vanish', async () => {
    await fc.assert(
      fc.property(pollsArb, (polls) => {
        const { perPoll } = run(polls);
        polls.forEach((p, i) => {
          if (p.outcome.kind !== 'Complete') expect(types(perPoll[i] ?? [])).not.toContain('EvseVanished');
        });
      }),
      RUNS,
    );
  });

  it('after a complete poll the state holds exactly the EVSEs that poll saw', async () => {
    await fc.assert(
      fc.property(pollsArb, (polls) => {
        const lastComplete = polls.findLastIndex((p) => p.outcome.kind === 'Complete');
        if (lastComplete < 0 || lastComplete !== polls.length - 1) return;
        const { state } = run(polls);
        const o = polls[lastComplete]?.outcome;
        const seen = o && o.kind !== 'Failed' ? new Set(o.reports.map((r) => r.evseKey)) : new Set();
        expect(new Set(Object.keys(state.evses))).toEqual(seen);
      }),
      RUNS,
    );
  });

  it('a status fact always differs from the status before it', async () => {
    await fc.assert(
      fc.property(pollsArb, (polls) => {
        const { events } = run(polls);
        for (const e of events)
          if (e.type === 'EvseStatusObserved' && e.previous !== null)
            expect(JSON.stringify(e.previous)).not.toBe(JSON.stringify(e.status));
      }),
      RUNS,
    );
  });
});
