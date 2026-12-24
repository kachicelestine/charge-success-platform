import { createContractValidator } from '@csp/event-contracts';
import { type ChargerId, err, ok } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import { createHealthBatchHandler } from '../../src/adapters/inbound/charger-events-batch-handler.ts';
import { InMemoryHealthStore } from '../../src/adapters/outbound/in-memory-health-store.ts';
import { applyHealthEvents } from '../../src/application/commands/apply-health-events.ts';
import type { HealthReadModel } from '../../src/application/ports/health-read-model.ts';
import type { HealthUnitOfWork } from '../../src/application/ports/health-store.ts';
import { emptyStationHealth } from '../../src/domain/station-health.ts';
import { healthDay } from '../support.ts';

export type HealthStoreHarness = { readonly store: HealthUnitOfWork & HealthReadModel };

const contracts = createContractValidator();
let n = 0;
const nextId = () => `CP-HS-${++n}`;
const feed = (store: HealthUnitOfWork, messages: { key: string; value: string }[]) =>
  createHealthBatchHandler({ apply: applyHealthEvents({ uow: store }), contracts })(messages);

/**
 * The HealthUnitOfWork + HealthReadModel contract, run against the in-memory fake and Postgres.
 * Read-model answers are compared with an in-memory oracle fed the same events.
 */
export const healthStoreContract = (name: string, harness: () => HealthStoreHarness) => {
  describe(`Health store contract: ${name}`, () => {
    it('creates, loads back at version 1, and rejects stale or duplicate saves', async () => {
      const { store } = harness();
      const id = nextId() as ChargerId;
      const s = { ...emptyStationHealth(id), lastSeq: 9, online: true };
      expect(await store.run((tx) => tx.saveHealth(s, 0))).toEqual(ok(undefined));
      expect(await store.run(async (tx) => ok(await tx.loadHealth(id)))).toEqual(ok({ ...s, version: 1 }));
      expect(await store.run((tx) => tx.saveHealth(s, 0))).toMatchObject({ ok: false });
      expect(await store.run((tx) => tx.saveHealth(s, 2))).toMatchObject({ ok: false });
    });

    it('rolls back aggregate and projections on error', async () => {
      const { store } = harness();
      const id = nextId() as ChargerId;
      const day = { fromDay: '2026-01-01', toDay: '2026-02-01', chargerId: id };
      const r = await store.run(async (tx) => {
        const s = emptyStationHealth(id);
        await tx.saveHealth(s, 0);
        await tx.project(
          id,
          [
            {
              evseId: 1,
              day: '2026-01-05',
              time: { upMs: 5, downMs: 0, offlineMs: 0, unknownMs: 0, excludedMs: 0 },
            },
          ],
          [],
          s,
        );
        return err('Abort');
      });
      expect(r).toEqual(err('Abort'));
      expect(await store.run(async (tx) => ok(await tx.loadHealth(id)))).toEqual(ok(null));
      expect((await store.portTime(day)).upMs).toBe(0);
    });

    it('accrues port time and states like the oracle, split by UTC day; redelivery changes nothing', async () => {
      const { store } = harness();
      const a = nextId();
      const b = nextId();
      const messages = [
        ...(await healthDay(a, ['success', 'connectorFault', 'authRejected'])),
        ...(await healthDay(b, ['earlyStop'])),
      ];
      const oracle = new InMemoryHealthStore();
      await feed(oracle, messages);
      await feed(store, messages);
      await feed(store, messages);

      for (const chargerId of [a, b]) {
        const r = { fromDay: '2026-01-01', toDay: '2026-02-01', chargerId };
        const time = await store.portTime(r);
        expect(time.upMs).toBeGreaterThan(0);
        expect(time.downMs).toBeGreaterThan(0);
        expect(time.offlineMs).toBeGreaterThan(0);
        expect(time).toEqual(await oracle.portTime(r));
        const days = await store.portTimeByDay(r);
        expect(days.map((d) => d.day)).toEqual(['2026-01-05', '2026-01-06']);
        expect(days).toEqual(await oracle.portTimeByDay(r));
        expect(await store.portStates(chargerId)).toEqual(await oracle.portStates(chargerId));
      }
      const range = { fromDay: '2026-01-01', toDay: '2026-02-01' };
      const mine = (rows: readonly { chargerId: string }[]) =>
        rows.filter((x) => x.chargerId === a || x.chargerId === b);
      expect(mine(await store.portTimeByCharger(range))).toEqual(mine(await oracle.portTimeByCharger(range)));
      expect(mine(await store.portTimeByPort(range))).toEqual(mine(await oracle.portTimeByPort(range)));
      const instants = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' };
      expect(mine(await store.outageSegments(instants))).toEqual(mine(await oracle.outageSegments(instants)));
    });

    it('records outage segments: a power cut, an under-voltage fault, a dropped link and a station fault', async () => {
      const { store } = harness();
      const id = nextId();
      const messages = await healthDay(id, ['powerLoss', 'undervoltage']);
      await feed(store, messages);
      await feed(store, messages); // redelivery opens and closes nothing twice
      const all = await store.outageSegments({
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-01T00:00:00.000Z',
        chargerId: id,
      });
      const ms = (x: { startedAt: string; endedAt: string | null }) =>
        x.endedAt === null ? null : Date.parse(x.endedAt) - Date.parse(x.startedAt);
      expect(all.map((x) => [x.evseId, x.state, x.stationWide, x.next, ms(x)])).toEqual([
        [1, 'Offline', true, 'Up', 2 * 60_000], // the power cut: the link drops for two minutes
        [1, 'Down', false, 'Up', 60_000], // under-voltage: the port reports Faulted for a minute
        [1, 'Offline', true, 'Up', 40 * 60_000], // the day's dropped link
        [1, 'Down', true, 'Up', 90 * 60_000], // EVSE 0 faulted: every port down
        [2, 'Offline', true, 'Up', 2 * 60_000],
        [2, 'Offline', true, 'Up', 40 * 60_000],
        [2, 'Down', true, 'Up', 90 * 60_000],
      ]);
      for (const x of all) expect(x.endedSeq).toBeGreaterThan(x.startedSeq);
      // Segments add up to the outage time uptime counted for each port.
      const byPort = await store.portTimeByPort({
        fromDay: '2026-01-01',
        toDay: '2026-02-01',
        chargerId: id,
      });
      for (const p of byPort)
        expect(all.filter((x) => x.evseId === p.evseId).reduce((t, x) => t + (ms(x) ?? 0), 0)).toBe(
          p.time.downMs + p.time.offlineMs,
        );
      // [from, to) overlap: a window that ends as the first segment starts holds nothing of it.
      const first = all[0];
      if (!first) throw new Error('no segments');
      const before = await store.outageSegments({
        from: '2026-01-01T00:00:00.000Z',
        to: first.startedAt,
        chargerId: id,
      });
      expect(before).toEqual([]);
      const during = await store.outageSegments({
        from: first.startedAt,
        to: new Date(Date.parse(first.startedAt) + 1).toISOString(),
        chargerId: id,
      });
      expect(during.map((x) => x.startedSeq)).toEqual(
        all.filter((x) => x.startedAt === first.startedAt).map((x) => x.startedSeq),
      );
    });
  });
};
