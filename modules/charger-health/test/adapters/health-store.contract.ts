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
    });
  });
};
