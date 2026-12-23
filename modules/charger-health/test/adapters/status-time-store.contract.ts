import { createContractValidator } from '@csp/event-contracts';
import { err, type Instant, ok } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import { createStatusObservationsBatchHandler } from '../../src/adapters/inbound/status-observations-batch-handler.ts';
import { InMemoryStatusTimeStore } from '../../src/adapters/outbound/in-memory-status-time-store.ts';
import { applyStatusObservations } from '../../src/application/commands/apply-status-observations.ts';
import type {
  StatusTimeReadModel,
  StatusTimeUnitOfWork,
} from '../../src/application/ports/status-time-store.ts';
import { statusTimeQueries } from '../../src/application/queries/status-time.ts';
import { emptyFeedTimeline, STATUS_TIME_POLICY_V1 } from '../../src/domain/feed-timeline.ts';
import { feedMessages, MIN, pollTimes, type ScriptedPoll } from '../status-support.ts';

export type StatusTimeStoreHarness = { readonly store: StatusTimeUnitOfWork & StatusTimeReadModel };

const contracts = createContractValidator();
const policy = STATUS_TIME_POLICY_V1;
let n = 0;
const nextFeed = () => `st-${++n}`;
const feed = (store: StatusTimeUnitOfWork, messages: { key: string; value: string }[]) =>
  createStatusObservationsBatchHandler({ apply: applyStatusObservations({ uow: store, policy }), contracts })(
    messages,
  );

/** A day of a small feed: changes, an unrecognised status, a new description, a gap, an EVSE that leaves. */
const HISTORY: ScriptedPoll[] = [
  {
    gapMin: 5,
    outcome: 'Complete',
    seen: [
      { key: 'a', status: 'AVAILABLE', kw: 150 },
      { key: 'b', status: 'CHARGING', kw: 50 },
      { key: 'c', status: 'WORKING', kw: 50 },
    ],
  },
  {
    gapMin: 10,
    outcome: 'Complete',
    seen: [
      { key: 'a', status: 'OUTOFORDER', kw: 150 },
      { key: 'b', status: 'CHARGING', kw: 150 },
      { key: 'c', status: 'WORKING', kw: 50 },
    ],
  },
  { gapMin: 10, outcome: 'Failed', seen: [] },
  { gapMin: 50, outcome: 'Partial', seen: [{ key: 'a', status: 'AVAILABLE', kw: 150 }] },
  {
    gapMin: 15,
    outcome: 'Complete',
    seen: [
      { key: 'a', status: 'AVAILABLE', kw: 150 },
      { key: 'b', status: 'UNKNOWN', kw: 150 },
    ],
  },
  {
    gapMin: 600,
    outcome: 'Complete',
    seen: [
      { key: 'a', status: 'CHARGING', kw: 150 },
      { key: 'b', status: 'UNKNOWN', kw: 150 },
      { key: 'c', status: 'AVAILABLE', kw: 50 },
    ],
  },
  {
    gapMin: 10,
    outcome: 'Complete',
    seen: [
      { key: 'a', status: 'CHARGING', kw: 150 },
      { key: 'c', status: 'AVAILABLE', kw: 50 },
    ],
  },
];

/**
 * The StatusTimeUnitOfWork + StatusTimeReadModel contract, run against the in-memory fake and
 * Postgres. Query answers are compared with an in-memory oracle fed the same messages.
 */
export const statusTimeStoreContract = (name: string, harness: () => StatusTimeStoreHarness) => {
  describe(`Status-time store contract: ${name}`, () => {
    it('creates, loads back at version 1, and rejects stale or duplicate saves', async () => {
      const { store } = harness();
      const id = nextFeed();
      const s = { ...emptyFeedTimeline(id, policy), lastSeq: 4, clock: 1_000 as Instant };
      expect(await store.run((tx) => tx.saveTimeline(s, 0))).toEqual(ok(undefined));
      expect(await store.run(async (tx) => ok(await tx.loadTimeline(id)))).toEqual(ok({ ...s, version: 1 }));
      expect(await store.run((tx) => tx.saveTimeline(s, 0))).toMatchObject({ ok: false });
      expect(await store.run((tx) => tx.saveTimeline(s, 2))).toMatchObject({ ok: false });
    });

    it('rolls back the timeline and its segments together on error', async () => {
      const { store } = harness();
      const id = nextFeed();
      const r = await store.run(async (tx) => {
        await tx.saveTimeline(emptyFeedTimeline(id, policy), 0);
        await tx.project(
          id,
          [
            {
              evseKey: 'a',
              from: 0 as Instant,
              to: 5 as Instant,
              status: { kind: 'Ocpi', status: 'Available' },
              description: null,
            },
          ],
          [{ from: 0 as Instant, to: 5 as Instant }],
        );
        return err('Abort');
      });
      expect(r).toEqual(err('Abort'));
      expect(await store.run(async (tx) => ok(await tx.loadTimeline(id)))).toEqual(ok(null));
      expect(await store.load(id, { from: 0 as Instant, to: 10 as Instant })).toBeNull();
    });

    it('two writers applying the same facts at once never store a segment twice', async () => {
      const { store } = harness();
      const id = nextFeed();
      const messages = feedMessages(id, HISTORY);
      const oracle = new InMemoryStatusTimeStore();
      await feed(oracle, messages);
      await feed(store, messages.slice(0, 4));
      const raced = await Promise.allSettled([feed(store, messages), feed(store, messages)]);
      // A writer that loses the race throws and its batch is redelivered.
      if (raced.some((r) => r.status === 'rejected')) await feed(store, messages);
      const all = { from: 0 as Instant, to: Date.parse('2100-01-01T00:00:00Z') as Instant };
      expect((await store.load(id, all))?.segments).toEqual((await oracle.load(id, all))?.segments);
      expect(await statusTimeQueries(store).statusTime(id, all)).toEqual(
        await statusTimeQueries(oracle).statusTime(id, all),
      );
    });

    it('answers like the oracle for whole and partial windows; redelivery changes nothing', async () => {
      const { store } = harness();
      const id = nextFeed();
      const messages = feedMessages(id, HISTORY);
      const oracle = new InMemoryStatusTimeStore();
      await feed(oracle, messages);
      await feed(store, messages.slice(0, 9));
      await feed(store, messages);
      await feed(store, messages.slice(3));

      const times = pollTimes(HISTORY);
      const first = times[0] as number;
      const last = times.at(-1) as number;
      const windows = [
        { from: 0, to: last + 60 * MIN },
        { from: first + 7 * MIN, to: first + 90 * MIN },
        { from: first + 100 * MIN, to: last - 5 * MIN },
        { from: last + MIN, to: last + 2 * MIN },
      ] as { from: Instant; to: Instant }[];
      for (const w of windows) {
        const want = await statusTimeQueries(oracle).statusTime(id, w);
        const got = await statusTimeQueries(store).statusTime(id, w);
        expect(got).toEqual(want);
      }
      const whole = await statusTimeQueries(store).statusTime(
        id,
        windows[0] as { from: Instant; to: Instant },
      );
      expect(whole?.summary.unobservedMs).toBeGreaterThan(0);
      expect(Object.keys(whole?.summary.observedMs ?? {}).sort()).toEqual([
        '?WORKING',
        'Available',
        'Charging',
        'OutOfOrder',
        'Unknown',
      ]);
      expect(whole?.gaps).toBe(0);
      expect(await store.feeds()).toContain(id);
    });
  });
};
