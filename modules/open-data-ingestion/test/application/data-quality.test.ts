import { describe, expect, it } from 'vitest';
import { pollCause, summariseDataQuality } from '../../src/application/queries/data-quality.ts';
import {
  applyPoll,
  emptyFeedSnapshot,
  type FeedEvent,
  type Poll,
  type PollOutcome,
} from '../../src/domain/feed-snapshot.ts';
import { at, complete, FEED, MIN, poll, report, T0 } from '../support.ts';

const failed = (failure: string, unreached = false): PollOutcome =>
  unreached ? { kind: 'Failed', failure, unreached: true } : { kind: 'Failed', failure };

const factsOf = (polls: readonly Poll[]): FeedEvent[] => {
  let state = emptyFeedSnapshot(FEED);
  const events: FeedEvent[] = [];
  for (const p of polls) {
    const r = applyPoll(state, p);
    state = r.state;
    events.push(...r.events);
  }
  return events;
};

const polled = (outcome: PollOutcome) => {
  const e = factsOf([poll(T0, outcome)]).find((x) => x.type === 'FeedPolled');
  if (e?.type !== 'FeedPolled') throw new Error('no FeedPolled fact');
  return e;
};

describe('pollCause: a feed is held responsible only for what it provably did', () => {
  it.each([
    ['a complete poll', complete([report('A', 'AVAILABLE')]), 'Ok'],
    ['a failure marked unreached (ADR 0018)', failed('Network: offline', true), 'NotReached'],
    ['an Unreachable failure', failed('Unreachable: getaddrinfo ENOTFOUND feed.example'), 'NotReached'],
    [
      'an older log: Network with no DNS answer',
      failed('Network: getaddrinfo EAI_AGAIN feed.example'),
      'NotReached',
    ],
    [
      'an older log: Network with no route out',
      failed('Network: connect ENETUNREACH 192.0.2.1:443'),
      'NotReached',
    ],
    ['an HTTP error', failed('Http: HTTP 403'), 'Refused'],
    ['a rate limit', failed('RateLimited: HTTP 429'), 'Refused'],
    ['a body that is not JSON', failed('NotJson: Unexpected token <'), 'Refused'],
    [
      'a partial read stopped by the feed',
      { ...complete([]), kind: 'Partial', failure: 'Http: HTTP 403' } as PollOutcome,
      'Refused',
    ],
    [
      'a connect timeout: it may have reached the feed',
      failed('Network: Connect Timeout Error'),
      'Uncertain',
    ],
    ['a read timeout', failed('Timeout: no answer in 30 s'), 'Uncertain'],
    ['a body over the size cap', failed('TooLarge: over 64 MiB'), 'Uncertain'],
    ['a failure text with no kind', failed('something odd'), 'Uncertain'],
  ])('%s', (_name, outcome, cause) => {
    expect(pollCause(polled(outcome))).toBe(cause);
  });
});

describe('summariseDataQuality', () => {
  const polls: Poll[] = [
    poll(T0 - 5 * MIN, failed('Timeout: no answer in 30 s')), // before the window
    poll(T0, complete([report('A', 'AVAILABLE'), report('B', 'CHARGING', null)])),
    poll(T0 + 10 * MIN, failed('Network: getaddrinfo EAI_AGAIN feed.example')),
    poll(T0 + 20 * MIN, failed('Http: HTTP 403')),
    poll(T0 + 30 * MIN, {
      kind: 'Partial',
      failure: 'Http: HTTP 403',
      reports: [report('A', 'AVAILABLE')],
      rejected: [],
      nonStandardEnvelope: null,
    }),
    poll(T0 + 40 * MIN, failed('Timeout: no answer in 30 s')),
    poll(T0 + 50 * MIN, complete([report('A', 'AVAILABLE')])), // B is no longer listed
    poll(T0 + 60 * MIN, complete([report('A', 'AVAILABLE'), report('B', 'AVAILABLE')])), // window end, excluded
  ];
  const q = summariseDataQuality(FEED, factsOf(polls), { from: at(T0), to: at(T0 + 60 * MIN) });

  it('counts polls by outcome, by cause and by failure kind, inside the window only', () => {
    expect(q.polls).toEqual({
      complete: 2,
      partial: 1,
      failed: 3,
      byCause: { Ok: 2, NotReached: 1, Refused: 2, Uncertain: 1 },
      byKind: { Network: 1, Http: 2, Timeout: 1 },
    });
    expect(q.attempts.map((a) => [(a.at - T0) / MIN, a.cause])).toEqual([
      [0, 'Ok'],
      [10, 'NotReached'],
      [20, 'Refused'],
      [30, 'Refused'],
      [40, 'Uncertain'],
      [50, 'Ok'],
    ]);
  });

  it('counts issue onsets, the EVSEs they touch, and EVSEs that stopped being listed', () => {
    expect(q.issues).toEqual({ MissingTimestamp: 1 });
    expect(q.evsesWithIssues).toBe(1);
    expect(q.vanished).toBe(1);
    expect(q.evses).toBe(1); // the last complete poll in the window listed A only
  });

  it('reaches back before the window for attempts only, never for counts', () => {
    const back = summariseDataQuality(
      FEED,
      factsOf(polls),
      { from: at(T0), to: at(T0 + 60 * MIN) },
      {
        attemptsFrom: at(T0 - 30 * MIN),
      },
    );
    expect(back.attempts.map((a) => [(a.at - T0) / MIN, a.cause]).slice(0, 2)).toEqual([
      [-5, 'Uncertain'],
      [0, 'Ok'],
    ]);
    expect(back.polls).toEqual(q.polls);
  });

  it("reads freshness from complete polls only: the feed's own timestamps", () => {
    // A reported 10 min before T0: 10 min old at T0, 60 min old at T0+50. B has no timestamp at T0.
    expect(q.freshness).toEqual({ polls: 2, medianAgeMinutes: 35, withoutTimestamp: 0.25, olderThanADay: 0 });
  });

  it("says until when the collector was backing off, by the feed's own schedule", () => {
    const facts = factsOf([
      poll(T0, complete([report('A', 'AVAILABLE')])),
      poll(T0 + 5 * MIN, failed('Http: HTTP 503'), 2_000),
      poll(T0 + 15 * MIN, failed('Unreachable: getaddrinfo ENOTFOUND feed.example', true), 2_000),
      poll(T0 + 25 * MIN, failed('Http: HTTP 503'), 2_000),
      poll(T0 + 50 * MIN, complete([report('A', 'AVAILABLE')])),
    ]);
    const s = summariseDataQuality(
      FEED,
      facts,
      { from: at(T0), to: at(T0 + 60 * MIN) },
      { intervalMs: 5 * MIN },
    );
    // One failure: 2 × 5 min, plus 10% jitter at most. The unreached poll keeps the count at one; the
    // next refusal makes it two: 4 × 5 min, plus 10%. A complete read ends the backoff.
    expect(s.attempts.map((a) => (a.backoffUntil === null ? null : (a.backoffUntil - a.at) / 1_000))).toEqual(
      [null, 2 + 11 * 60, 2 + 11 * 60, 2 + 22 * 60, null],
    );
    expect(
      summariseDataQuality(FEED, facts, { from: at(T0), to: at(T0 + 60 * MIN) }).attempts[1]?.backoffUntil,
    ).toBeNull();
  });

  it('carries in a backoff still running at the lookback cutoff, however long the Retry-After', () => {
    // Refused at 00:00 with a six-hour Retry-After; the report looks back to 01:30 for a 02:00 window.
    const facts = factsOf([
      poll(T0 - 120 * MIN, complete([report('A', 'AVAILABLE')])),
      { ...poll(T0 - 120 * MIN + 5 * MIN, failed('RateLimited: HTTP 429')), retryAfterMs: 6 * 60 * MIN },
      poll(T0 + 241 * MIN, complete([report('A', 'AVAILABLE')])),
    ]);
    const window = { from: at(T0), to: at(T0 + 300 * MIN) };
    const s = summariseDataQuality(FEED, facts, window, {
      attemptsFrom: at(T0 - 30 * MIN),
      intervalMs: 5 * MIN,
    });
    expect(
      s.attempts.map((a) => [
        (a.at - T0) / MIN,
        a.cause,
        a.backoffUntil === null ? null : (a.backoffUntil - T0) / MIN,
      ]),
    ).toEqual([
      [-115, 'Refused', -115 + 360 + 1 / 60],
      [241, 'Ok', null],
    ]);
    // Counts stay inside the window: the refusal is before it.
    expect(s.polls.failed).toBe(0);
    // A wait that ended before the cutoff, or a poll that wasn't backing off, is not carried in.
    const short = factsOf([
      poll(T0 - 120 * MIN, complete([report('A', 'AVAILABLE')])),
      poll(T0 - 115 * MIN, failed('Http: HTTP 503')),
      poll(T0 + 241 * MIN, complete([report('A', 'AVAILABLE')])),
    ]);
    expect(
      summariseDataQuality(FEED, short, window, { attemptsFrom: at(T0 - 30 * MIN), intervalMs: 5 * MIN })
        .attempts,
    ).toHaveLength(1);
    expect(
      summariseDataQuality(FEED, facts, window, { attemptsFrom: at(T0 - 30 * MIN) }).attempts,
    ).toHaveLength(1);
  });

  it('a backoff after only our own network failures is ours: no backoff is stated', () => {
    // A collector from before ADR 0018 counted DNS failures and backed off on them.
    const facts = factsOf([
      poll(T0, complete([report('A', 'AVAILABLE')])),
      poll(T0 + 5 * MIN, failed('Network: getaddrinfo EAI_AGAIN feed.example')),
      poll(T0 + 15 * MIN, failed('Network: getaddrinfo EAI_AGAIN feed.example')),
      poll(T0 + 35 * MIN, failed('Timeout: no answer in 30 s')),
    ]);
    const s = summariseDataQuality(
      FEED,
      facts,
      { from: at(T0), to: at(T0 + 60 * MIN) },
      { intervalMs: 5 * MIN },
    );
    // The timeout makes the row possibly the feed's: from then on the wait is stated (8 × 5 min + 10%).
    expect(s.attempts.map((a) => (a.backoffUntil === null ? null : (a.backoffUntil - a.at) / MIN))).toEqual([
      null,
      null,
      null,
      1_000 / MIN + 44,
    ]);
  });

  it('is empty, not wrong, for a window with no polls', () => {
    const none = summariseDataQuality(FEED, factsOf(polls), {
      from: at(T0 + 90 * MIN),
      to: at(T0 + 99 * MIN),
    });
    expect(none.attempts).toEqual([]);
    expect(none.evses).toBeNull();
    expect(none.freshness).toEqual({
      polls: 0,
      medianAgeMinutes: null,
      withoutTimestamp: null,
      olderThanADay: null,
    });
  });
});
