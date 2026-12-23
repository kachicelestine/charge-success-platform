import { err, type Instant, ok, type Result } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import { InMemoryFeedLog, InMemoryRawArchive } from '../../src/adapters/outbound/in-memory-archive.ts';
import { createFeedPoller } from '../../src/application/commands/poll-feed.ts';
import type {
  FeedDefinition,
  FeedSource,
  FetchedFeed,
  FetchFailure,
  FetchProblem,
  RawPage,
} from '../../src/application/ports/feed-source.ts';
import { summariseFeed } from '../../src/application/queries/feed-summary.ts';
import { FEED, MIN, report, T0 } from '../support.ts';

const FEED_DEF: FeedDefinition = {
  id: FEED,
  format: { kind: 'OcpiLocations' },
  url: 'https://feed.example/locations',
  intervalSeconds: 300,
};
const body = (s: string): RawPage => ({
  url: FEED_DEF.url,
  httpStatus: 200,
  notModified: false,
  body: new TextEncoder().encode(s),
});

class ScriptedSource implements FeedSource {
  private readonly script: Result<FetchedFeed, FetchFailure>[];
  private readonly clock: TestClock;
  constructor(script: Result<FetchedFeed, FetchFailure>[], clock: TestClock) {
    this.script = script;
    this.clock = clock;
  }
  async fetch(): Promise<Result<FetchedFeed, FetchFailure>> {
    this.clock.advance(1_500);
    const next = this.script.shift();
    if (!next) throw new Error('script ran out');
    return next;
  }
}

class TestClock {
  private t: number;
  constructor(t: number) {
    this.t = t;
  }
  now = (): Instant => this.t as Instant;
  advance(ms: number) {
    this.t += ms;
  }
}

const fixedRng = { next: () => 0.5, int: (min: number) => min };

const fetched = (
  reports: ReturnType<typeof report>[],
  stoppedEarly: FetchProblem | null = null,
): Result<FetchedFeed, FetchFailure> =>
  ok({
    pages: [body(JSON.stringify(reports))],
    content: { reports, rejected: [], nonStandardEnvelope: null },
    stoppedEarly,
  });

const setup = (script: Result<FetchedFeed, FetchFailure>[]) => {
  const clock = new TestClock(T0);
  const log = new InMemoryFeedLog();
  const archive = new InMemoryRawArchive();
  const make = () =>
    createFeedPoller({
      feed: FEED_DEF,
      source: new ScriptedSource(script, clock),
      archive,
      log,
      clock,
      rng: fixedRng,
    });
  return { clock, log, archive, poller: make(), make };
};

describe('poll a feed', () => {
  it('archives the raw body, logs the facts, and moves state on', async () => {
    const { poller, log, archive } = setup([fetched([report('A', 'AVAILABLE'), report('B', 'OUTOFORDER')])]);
    const summary = await poller.pollOnce();
    expect(summary).toMatchObject({
      outcome: 'Complete',
      failureKind: null,
      durationMs: 1_500,
      pages: 1,
      evses: 2,
      changed: 2,
    });
    expect(summary.nextDelayMs).toBe(300_000);
    expect(log.records).toHaveLength(1);
    expect(log.records[0]?.events).toEqual(summary.events);
    const sha = log.records[0]?.pages[0]?.sha256 ?? '';
    expect(new TextDecoder().decode((await archive.read(FEED, sha)) ?? new Uint8Array())).toContain('LOC/A');
    expect(summariseFeed(poller.snapshot())).toMatchObject({
      evses: 2,
      rapid: 2,
      byStatus: { Available: 1, OutOfOrder: 1 },
    });
  });

  it('logs a reused document as evidence but counts only the responses the poll received', async () => {
    const reused: RawPage = { ...body('{"table":"from an earlier poll"}'), reused: true };
    const { poller, log } = setup([
      ok({
        pages: [body('{"statuses":[]}'), reused],
        content: { reports: [report('A', 'AVAILABLE')], rejected: [], nonStandardEnvelope: null },
        stoppedEarly: null,
      }),
    ]);
    const summary = await poller.pollOnce();
    expect(summary).toMatchObject({ pages: 1, bytes: '{"statuses":[]}'.length });
    expect(log.records[0]?.pages.map((p) => p.reused ?? false)).toEqual([false, true]);
  });

  it('a restarted collector repairs its log first, then rebuilds the same state from it', async () => {
    const { poller, make, log } = setup([
      fetched([report('A', 'AVAILABLE')]),
      fetched([report('A', 'CHARGING'), report('B', 'WORKING')]),
    ]);
    await poller.pollOnce();
    await poller.pollOnce();
    const restarted = make();
    expect(log.repaired).toEqual([]);
    expect(await restarted.restore()).toEqual({ records: 2, evses: 2, seq: poller.snapshot().seq });
    expect(log.repaired).toEqual([FEED]);
    expect(restarted.snapshot()).toEqual(poller.snapshot());
  });

  it('records a failed poll with its evidence, backs off, and resets after the next good poll', async () => {
    const failure = err<FetchFailure>({
      kind: 'RateLimited',
      detail: 'HTTP 429',
      retryAfterMs: null,
      pages: [body('slow down')],
    });
    const { poller, log } = setup([failure, { ...failure }, fetched([report('A', 'AVAILABLE')])]);
    const first = await poller.pollOnce();
    expect(first).toMatchObject({ outcome: 'Failed', failureKind: 'RateLimited', nextDelayMs: 600_000 });
    expect((await poller.pollOnce()).nextDelayMs).toBe(1_200_000);
    expect((await poller.pollOnce()).nextDelayMs).toBe(300_000);
    expect(log.records[0]?.pages).toHaveLength(1);
    expect(log.records[0]?.events).toEqual([
      expect.objectContaining({ type: 'FeedPolled', failure: 'RateLimited: HTTP 429' }),
    ]);
  });

  it('does not back off when the request never left this machine, and a restart agrees', async () => {
    const unreachable = err<FetchFailure>({
      kind: 'Unreachable',
      detail: 'fetch failed: getaddrinfo ENOTFOUND feed.example',
      retryAfterMs: null,
      pages: [],
    });
    const refused = err<FetchFailure>({ kind: 'Http', detail: 'HTTP 403', retryAfterMs: null, pages: [] });
    const { poller, log, make } = setup([
      refused,
      { ...unreachable },
      { ...unreachable },
      fetched([report('A', 'AVAILABLE')]),
    ]);
    // A refusal backs off; our own outage neither adds to that nor clears it.
    expect((await poller.pollOnce()).nextDelayMs).toBe(600_000);
    const lost = await poller.pollOnce();
    expect(lost).toMatchObject({ outcome: 'Failed', failureKind: 'Unreachable', nextDelayMs: 600_000 });
    expect(lost.events.at(-1)).toMatchObject({ type: 'FeedPolled', unreached: true });
    expect((await poller.pollOnce()).nextDelayMs).toBe(600_000);
    const restarted = make();
    await restarted.restore();
    expect(restarted.snapshot().consecutiveFailures).toBe(1);
    expect((await poller.pollOnce()).nextDelayMs).toBe(300_000);
    expect(log.records.map((r) => r.events.at(-1))).toEqual([
      expect.not.objectContaining({ unreached: true }),
      expect.objectContaining({ unreached: true }),
      expect.objectContaining({ unreached: true }),
      expect.not.objectContaining({ unreached: true }),
    ]);
  });

  it("waits at least as long as the server's Retry-After", async () => {
    const { poller } = setup([
      err({ kind: 'RateLimited', detail: 'HTTP 429', retryAfterMs: 7_200_000, pages: [] }),
    ]);
    expect((await poller.pollOnce()).nextDelayMs).toBe(7_200_000);
  });

  it('a feed that stopped early is a partial poll, and backs off like a failure', async () => {
    const { poller } = setup([
      fetched([report('A', 'AVAILABLE')], { kind: 'Http', detail: 'HTTP 403', retryAfterMs: null }),
    ]);
    const summary = await poller.pollOnce();
    expect(summary).toMatchObject({
      outcome: 'Partial',
      failureKind: 'Http',
      evses: 1,
      // Cut off mid-feed (a rate limit, a 403): the server wants less traffic, not more.
      nextDelayMs: 600_000,
    });
    expect(summary.events.at(-1)).toMatchObject({ type: 'FeedPolled', failure: 'Http: HTTP 403' });
  });

  it('keeps a Retry-After that arrived mid-feed, not only on the first page', async () => {
    const { poller } = setup([
      fetched([report('A', 'AVAILABLE')], {
        kind: 'RateLimited',
        detail: 'HTTP 429',
        retryAfterMs: 3_600_000,
      }),
    ]);
    const summary = await poller.pollOnce();
    expect(summary).toMatchObject({ outcome: 'Partial', failureKind: 'RateLimited', nextDelayMs: 3_600_000 });
    expect(summary.events.at(-1)).toMatchObject({ type: 'FeedPolled', retryAfterMs: 3_600_000 });
  });

  it('a restart keeps the backoff and the Retry-After the log recorded', async () => {
    const limited = err<FetchFailure>({
      kind: 'RateLimited',
      detail: 'HTTP 429',
      retryAfterMs: 7_200_000,
      pages: [],
    });
    const { poller, make, clock } = setup([limited]);
    await poller.pollOnce();
    clock.advance(60_000);
    const restarted = make();
    await restarted.restore();
    expect(restarted.snapshot()).toMatchObject({ consecutiveFailures: 1, retryAfterMs: 7_200_000 });
    // Two hours from the end of the poll, less the minute that passed: not the five-minute interval.
    expect(restarted.resumeDelayMs()).toBe(7_200_000 - 60_000);
  });

  it('a restart after good polls waits out the rest of the interval; a feed never polled starts now', async () => {
    const { poller, make, clock } = setup([fetched([report('A', 'AVAILABLE')])]);
    expect(poller.resumeDelayMs()).toBe(0);
    await poller.pollOnce();
    clock.advance(100_000);
    const restarted = make();
    await restarted.restore();
    expect(restarted.resumeDelayMs()).toBe(300_000 - 100_000);
    clock.advance(1_000_000);
    expect(restarted.resumeDelayMs()).toBe(0);
  });

  it('replays records logged before Retry-After was recorded', async () => {
    const { poller, log, make } = setup([fetched([report('A', 'AVAILABLE')])]);
    await poller.pollOnce();
    const r = log.records[0];
    if (!r) throw new Error('no record');
    // Records written by the first version of the collector have no retryAfterMs on FeedPolled.
    log.records[0] = {
      ...r,
      events: r.events.map((e) => {
        if (e.type !== 'FeedPolled') return e;
        const { retryAfterMs: _gone, ...legacy } = e;
        return legacy as typeof e;
      }),
    };
    const restarted = make();
    await restarted.restore();
    expect(restarted.snapshot()).toEqual(poller.snapshot());
  });

  it('if the evidence cannot be archived, nothing is logged and state does not move', async () => {
    const { poller, log, archive } = setup([
      fetched([report('A', 'AVAILABLE')]),
      fetched([report('A', 'AVAILABLE')]),
    ]);
    const save = archive.save.bind(archive);
    archive.save = async () => {
      throw new Error('disk full');
    };
    await expect(poller.pollOnce()).rejects.toThrow('disk full');
    expect(log.records).toEqual([]);
    expect(poller.snapshot().seq).toBe(0);
    archive.save = save;
    expect((await poller.pollOnce()).events[0]).toMatchObject({ seq: 1, type: 'EvseStatusObserved' });
  });

  it('if the log cannot be appended, state does not move and the next poll decides again', async () => {
    const { poller, log } = setup([fetched([report('A', 'AVAILABLE')]), fetched([report('A', 'AVAILABLE')])]);
    const append = log.append.bind(log);
    log.append = async () => {
      throw new Error('EIO');
    };
    await expect(poller.pollOnce()).rejects.toThrow('EIO');
    expect(poller.snapshot().seq).toBe(0);
    log.append = append;
    expect((await poller.pollOnce()).changed).toBe(1);
  });

  it('refuses to start from a log with a gap in its facts', async () => {
    const { poller, log, make } = setup([
      fetched([report('A', 'AVAILABLE')]),
      fetched([report('A', 'CHARGING')]),
    ]);
    await poller.pollOnce();
    await poller.pollOnce();
    log.records.splice(0, 1);
    await expect(make().restore()).rejects.toThrow(/seq 1 belongs/);
  });

  it('refuses a log with a gap inside one record, or a fact from another feed', async () => {
    const { poller, log, make } = setup([fetched([report('A', 'AVAILABLE'), report('B', 'AVAILABLE')])]);
    await poller.pollOnce();
    const r = log.records[0];
    if (!r) throw new Error('no record');
    log.records[0] = { ...r, events: r.events.filter((e) => e.seq !== 2) };
    await expect(make().restore()).rejects.toThrow(/seq 3 where seq 2 belongs/);
    log.records[0] = {
      ...r,
      events: r.events.map((e) => (e.seq === 2 ? { ...e, feedId: 'uk-x' as typeof e.feedId } : e)),
    };
    await expect(make().restore()).rejects.toThrow(/uk-x seq 2/);
  });

  it('measures duration with the injected clock', async () => {
    const { poller, clock } = setup([fetched([])]);
    clock.advance(10 * MIN);
    expect((await poller.pollOnce()).durationMs).toBe(1_500);
  });
});
