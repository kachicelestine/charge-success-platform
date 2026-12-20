import { createContractValidator } from '@csp/event-contracts';
import { type ChargerId, err, ok } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import { createChargerEventsBatchHandler } from '../../src/adapters/inbound/charger-events-batch-handler.ts';
import { InMemoryChargingStore } from '../../src/adapters/outbound/in-memory-charging-store.ts';
import { applyChargerEvents } from '../../src/application/commands/apply-charger-events.ts';
import type { ChargingReadModel } from '../../src/application/ports/charging-read-model.ts';
import type { ChargingUnitOfWork } from '../../src/application/ports/charging-store.ts';
import { DEFAULT_POLICIES } from '../../src/domain/policies.ts';
import { emptyStationActivity } from '../../src/domain/station-activity.ts';
import { chargerEventMessages, playBehaviors } from '../support.ts';

export type ChargingStoreHarness = {
  readonly store: ChargingUnitOfWork & ChargingReadModel;
  outboxCount(chargerId: string): Promise<number>;
};

const contracts = createContractValidator();
const RANGE = { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' };
let n = 0;
const nextId = () => `CP-CS-${++n}`;

const feed = async (store: ChargingUnitOfWork, messages: { key: string; value: string }[]) => {
  const handle = createChargerEventsBatchHandler({
    apply: applyChargerEvents({ uow: store, policies: DEFAULT_POLICIES }),
    contracts,
  });
  await handle(messages);
};

/**
 * The ChargingUnitOfWork + ChargingReadModel contract, run against the in-memory fake and against
 * Postgres. Read-model answers are also compared with an in-memory oracle fed the same events.
 */
export const chargingStoreContract = (name: string, harness: () => ChargingStoreHarness) => {
  describe(`Charging store contract: ${name}`, () => {
    it('creates, loads back at version 1, and rejects stale or duplicate saves', async () => {
      const { store } = harness();
      const id = nextId() as ChargerId;
      const s = { ...emptyStationActivity(id), attemptCount: 2, eventCount: 7 };
      expect(await store.run((tx) => tx.saveActivity(s, 0))).toEqual(ok(undefined));
      expect(await store.run(async (tx) => ok(await tx.loadActivity(id)))).toEqual(ok({ ...s, version: 1 }));
      expect(await store.run((tx) => tx.saveActivity(s, 0))).toMatchObject({ ok: false });
      expect(await store.run((tx) => tx.saveActivity({ ...s, version: 1 }, 1))).toEqual(ok(undefined));
      expect(await store.run((tx) => tx.saveActivity(s, 1))).toMatchObject({ ok: false });
      const missing = emptyStationActivity(`${id}-X` as ChargerId);
      expect(await store.run((tx) => tx.saveActivity(missing, 4))).toMatchObject({ ok: false });
    });

    it('rolls back aggregate, outbox and projection on error', async () => {
      const h = harness();
      const id = nextId();
      const records = await playBehaviors(id, '1.6', ['success']);
      const oracle = new InMemoryChargingStore(DEFAULT_POLICIES.success.version);
      await feed(oracle, await chargerEventMessages(records));
      const state = oracle.activities.get(id as ChargerId);
      if (!state) throw new Error('oracle produced no aggregate');
      const r = await h.store.run(async (tx) => {
        await tx.saveActivity({ ...state, version: 0 }, 0);
        await tx.appendToOutbox(id as ChargerId, []);
        return err('Abort');
      });
      expect(r).toEqual(err('Abort'));
      expect(await h.store.run(async (tx) => ok(await tx.loadActivity(id as ChargerId)))).toEqual(ok(null));
      expect(await h.outboxCount(id)).toBe(0);
    });

    it('projects attempts and answers every query like the oracle; redelivery changes nothing', async () => {
      const h = harness();
      const a = nextId();
      const b = nextId();
      const messages = [
        ...(await chargerEventMessages(
          await playBehaviors(a, '1.6', ['success', 'authRejected', 'retryAfterRejection', 'plugAndLeave']),
        )),
        ...(await chargerEventMessages(
          await playBehaviors(b, '2.0.1', ['connectorFault', 'success', 'earlyStop']),
        )),
      ];
      const oracle = new InMemoryChargingStore(DEFAULT_POLICIES.success.version);
      await feed(oracle, messages);
      await feed(h.store, messages);
      await feed(h.store, messages); // redelivery is a no-op

      const scoped = { ...RANGE, chargerId: a };
      // success ✓ first · authRejected ✗ first · retry: ✗ first then ✓ retry · plugAndLeave ✗ first
      expect(await h.store.counts(scoped)).toEqual({
        firstSucceeded: 1,
        firstFailed: 3,
        succeeded: 2,
        failed: 3,
        open: 0,
      });
      expect(await h.store.counts(scoped)).toEqual(await oracle.counts(scoped));
      expect((await h.store.failureReasons(scoped)).reduce((n, x) => n + x.count, 0)).toBe(3);
      for (const id of [a, b]) {
        const r = { ...RANGE, chargerId: id };
        expect(await h.store.countsByDay(r)).toEqual(await oracle.countsByDay(r));
        expect(await h.store.attempts({ ...r, limit: 50 })).toEqual(
          await oracle.attempts({ ...r, limit: 50 }),
        );
        expect(await h.store.failureReasons(r)).toEqual(await oracle.failureReasons(r));
        expect(await h.store.failureReasons({ ...r, firstOnly: true })).toEqual(
          await oracle.failureReasons({ ...r, firstOnly: true }),
        );
        expect(await h.store.attempts({ ...r, status: 'Failed', limit: 2 })).toEqual(
          await oracle.attempts({ ...r, status: 'Failed', limit: 2 }),
        );
      }
      const mine = (rows: readonly { chargerId: string }[]) =>
        rows.filter((x) => x.chargerId === a || x.chargerId === b);
      expect(mine(await h.store.countsByCharger(RANGE))).toEqual(mine(await oracle.countsByCharger(RANGE)));
      expect(await h.outboxCount(a)).toBe(oracle.outbox.filter((m) => m.key === a).length);
    });
  });
};
