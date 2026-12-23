import { createContractValidator } from '@csp/event-contracts';
import { err, type Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createStatusObservationsBatchHandler } from '../../src/adapters/inbound/status-observations-batch-handler.ts';
import { InMemoryStatusTimeStore } from '../../src/adapters/outbound/in-memory-status-time-store.ts';
import { applyStatusObservations } from '../../src/application/commands/apply-status-observations.ts';
import { statusTimeQueries } from '../../src/application/queries/status-time.ts';
import { STATUS_TIME_POLICY_V1 } from '../../src/domain/feed-timeline.ts';
import {
  feedMessages,
  MIN,
  oracleStatusTime,
  pollTimes,
  type ScriptedPoll,
  scriptedPolls,
  T0,
} from '../status-support.ts';

const contracts = createContractValidator();
const policy = STATUS_TIME_POLICY_V1;
const ALL = { from: 0 as Instant, to: Date.parse('2100-01-01T00:00:00Z') as Instant };

const consumer = (store = new InMemoryStatusTimeStore()) => ({
  store,
  handle: createStatusObservationsBatchHandler({
    apply: applyStatusObservations({ uow: store, policy }),
    contracts,
  }),
  query: statusTimeQueries(store),
});

describe('status time from status-observations.v1', () => {
  it('matches a minute-by-minute model of the polls, through the real decider and contract', async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPolls(), async (polls) => {
        const c = consumer();
        const summary = await c.handle(feedMessages('uk-1', polls));
        expect(summary).toMatchObject({ invalid: 0, gaps: [] });
        const oracle = oracleStatusTime(polls, policy.carryMs / MIN);
        const got = await c.query.statusTime('uk-1', ALL);
        expect(got?.summary.observedMs ?? {}).toEqual(oracle.observedMs);
        expect(got?.summary.unobservedMs ?? 0).toBe(oracle.unobservedMs);
        expect(got?.settledUntil).toBe(new Date(oracle.to).toISOString());
      }),
      { numRuns: 150 },
    );
  });

  it('gives the same status time however the facts are batched or redelivered (live equals replay)', async () => {
    await fc.assert(
      fc.asyncProperty(
        scriptedPolls(20),
        fc.array(fc.nat(), { maxLength: 6 }),
        fc.array(fc.nat(), { maxLength: 3 }),
        async (polls, cuts, repeats) => {
          const messages = feedMessages('uk-1', polls);
          const once = consumer();
          await once.handle(messages);

          const bounds = [...new Set(cuts.map((c) => c % (messages.length + 1)))].sort((a, b) => a - b);
          const batches = [0, ...bounds, messages.length]
            .slice(1)
            .map((end, i, all) => messages.slice(i === 0 ? 0 : (all[i - 1] as number), end));
          const chunked = consumer();
          for (const [i, b] of batches.entries()) {
            await chunked.handle(b);
            // An at-least-once relay may send a batch again, whole or in part.
            if (repeats.includes(i))
              await chunked.handle(messages.slice(0, Math.max(0, (bounds[i] ?? 0) - 1)));
          }
          const a = await once.query.statusTime('uk-1', ALL);
          const b = await chunked.query.statusTime('uk-1', ALL);
          expect(b?.intervals).toEqual(a?.intervals);
          expect(b?.gaps).toBe(0);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('clips to a window: time outside it is not counted, observed or not', async () => {
    const polls: ScriptedPoll[] = [
      { gapMin: 1, outcome: 'Complete', seen: [{ key: 'a', status: 'AVAILABLE', kw: 150 }] },
      { gapMin: 10, outcome: 'Complete', seen: [{ key: 'a', status: 'OUTOFORDER', kw: 150 }] },
      { gapMin: 60, outcome: 'Complete', seen: [{ key: 'a', status: 'OUTOFORDER', kw: 150 }] },
    ];
    const c = consumer();
    await c.handle(feedMessages('uk-1', polls));
    const [t1, t2] = pollTimes(polls) as [number, number, number];
    const got = await c.query.statusTime('uk-1', {
      from: (t1 + 5 * MIN) as Instant,
      to: (t2 + 40 * MIN) as Instant,
    });
    // 5 min Available; Out of order from t2, covered for 30 min, then unobserved until the window ends.
    expect(got?.summary).toEqual({
      observedMs: { Available: 5 * MIN, OutOfOrder: 30 * MIN },
      unobservedMs: 10 * MIN,
      evses: 1,
    });
    expect(got?.intervals.every((i) => i.description?.maxPowerKw === 150)).toBe(true);
  });

  it('ignores fact types it does not know without losing its place, and reports a lost fact', async () => {
    const c = consumer();
    const at = (min: number) => new Date(T0 + min * MIN).toISOString();
    const polled = (seq: number, min: number) =>
      JSON.stringify({
        id: `uk-9:${seq}`,
        feedId: 'uk-9',
        seq,
        polledAt: at(min),
        type: 'FeedPolled',
        outcome: 'Complete',
        failure: null,
        durationMs: 5,
        evses: 0,
        changed: 0,
        rejected: 0,
        retryAfterMs: null,
      });
    const future = JSON.stringify({
      id: 'uk-9:2',
      feedId: 'uk-9',
      seq: 2,
      polledAt: at(1),
      type: 'EvseRenamed',
      x: 1,
    });
    const first = await c.handle([
      { key: 'uk-9', value: polled(1, 0) },
      { key: 'uk-9', value: future },
      { key: 'uk-9', value: '{not json' },
      { key: 'uk-9', value: JSON.stringify({ type: 'FeedPolled', feedId: 'uk-9' }) },
      { key: 'uk-9', value: polled(3, 2) },
    ]);
    expect(first).toMatchObject({ invalid: 2, feeds: 1, applied: 3, gaps: [] });
    const second = await c.handle([{ key: 'uk-9', value: polled(7, 4) }]);
    expect(second.gaps).toEqual([{ feedId: 'uk-9', gaps: 1 }]);
    // One fact applied, though the sequence moved from 3 to 7.
    expect(second.applied).toBe(1);
    expect((await c.query.statusTime('uk-9', ALL))?.gaps).toBe(1);
    expect(await c.query.feeds()).toEqual(['uk-9']);
    expect(await c.query.statusTime('nope', ALL)).toBeNull();
  });

  it("reports a feed's gaps as it commits, even if a later feed in the batch fails", async () => {
    const store = new InMemoryStatusTimeStore();
    const apply = applyStatusObservations({ uow: store, policy });
    const heard: [string, number][] = [];
    const handle = createStatusObservationsBatchHandler({
      apply: (cmd) =>
        cmd.feedId === 'uk-b'
          ? Promise.resolve(err({ kind: 'ConcurrencyConflict' as const, feedId: cmd.feedId }))
          : apply(cmd),
      contracts,
      onGaps: (feedId, gaps) => heard.push([feedId, gaps]),
    });
    // uk-a's facts start at seq 3, so two were lost before them; uk-b can't be saved.
    const a = feedMessages('uk-a', [{ gapMin: 5, outcome: 'Complete', seen: [] }]).map((m) => {
      const v = JSON.parse(m.value) as { seq: number };
      return { key: m.key, value: JSON.stringify({ ...v, seq: v.seq + 2, id: `uk-a:${v.seq + 2}` }) };
    });
    const b = feedMessages('uk-b', [{ gapMin: 5, outcome: 'Complete', seen: [] }]);
    await expect(handle([...a, ...b])).rejects.toThrow(/uk-b/);
    expect(heard).toEqual([['uk-a', 1]]);
    expect(store.timelines.get('uk-a')?.gaps).toBe(1);
  });
});
