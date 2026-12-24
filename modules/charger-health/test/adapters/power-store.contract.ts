import { createContractValidator, type SignalEventV1 } from '@csp/event-contracts';
import { type ChargerId, err, ok } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import { createPowerBatchHandler } from '../../src/adapters/inbound/power-batch-handler.ts';
import { toPowerObservation } from '../../src/adapters/inbound/power-observation-mapper.ts';
import { applyPowerEvents } from '../../src/application/commands/apply-power-events.ts';
import type { PowerReadModel } from '../../src/application/ports/power-read-model.ts';
import type { PowerUnitOfWork } from '../../src/application/ports/power-store.ts';
import { powerQueries, summarisePower } from '../../src/application/queries/power.ts';
import {
  applyPowerObservation,
  emptyStationPower,
  POWER_POLICY_V1,
  type PowerEvent,
} from '../../src/domain/station-power.ts';
import { powerQueue } from '../support.ts';

export type PowerStoreHarness = {
  readonly store: PowerUnitOfWork & PowerReadModel;
  /** The outbox rows for one station, oldest first, as published. */
  outbox(chargerId: string): Promise<readonly { topic: string; value: unknown }[]>;
};

const contracts = createContractValidator();
const RANGE = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' };
let n = 0;
const nextId = () => `CP-PS-${++n}`;
const feed = (store: PowerUnitOfWork, messages: readonly { key: string; value: string }[]) =>
  createPowerBatchHandler({ apply: applyPowerEvents({ uow: store, policy: POWER_POLICY_V1 }), contracts })(
    messages,
  );

/** The same messages folded straight through the domain: the oracle the stores must agree with. */
const oracle = (messages: readonly { value: string }[]) => {
  let s = emptyStationPower('oracle' as ChargerId);
  const events: PowerEvent[] = [];
  for (const m of messages) {
    const checked = contracts.check('charger-events.v1', JSON.parse(m.value));
    const o = checked.ok ? toPowerObservation(checked.value) : null;
    if (!o) continue;
    const r = applyPowerObservation(s, o, POWER_POLICY_V1);
    s = r.state;
    events.push(...r.events);
  }
  return events;
};

/**
 * The PowerUnitOfWork + PowerReadModel contract, run against the in-memory fake and Postgres, so the
 * fake the offline pipeline uses can't drift from the real store.
 */
export const powerStoreContract = (name: string, harness: () => PowerStoreHarness) => {
  describe(`Power store contract: ${name}`, () => {
    it('creates, loads back at version 1, and rejects stale or duplicate saves', async () => {
      const { store } = harness();
      const id = nextId() as ChargerId;
      const s = { ...emptyStationPower(id), lastSeq: 9, referenceW: 50_000 };
      expect(await store.run((tx) => tx.savePower(s, 0))).toEqual(ok(undefined));
      expect(await store.run(async (tx) => ok(await tx.loadPower(id)))).toEqual(ok({ ...s, version: 1 }));
      expect(await store.run((tx) => tx.savePower(s, 0))).toMatchObject({ ok: false });
      expect(await store.run((tx) => tx.savePower(s, 2))).toMatchObject({ ok: false });
    });

    it.each(['1.6', '2.0.1'] as const)(
      'OCPP %s: a draining queue through real ingestion: every summary in the read model and the outbox, as the domain decided',
      async (version) => {
        const { store, outbox } = harness();
        const id = nextId();
        const messages = await powerQueue(id, version);
        await feed(store, messages);
        const expected = oracle(messages);
        expect(expected.map((e) => e.session.supply)).toEqual([
          'Full',
          'Limited',
          'Depleting',
          'Exhausted',
          'Exhausted',
        ]);
        const rows = await store.sessionPower({ ...RANGE, chargerId: id, limit: 100 });
        expect(rows.map((r) => [r.sourceSeq, r.supply, r.lowestOfferedW, r.chain, r.evidence])).toEqual(
          [...expected]
            .reverse()
            .map((e) => [
              e.session.sourceSeq,
              e.session.supply,
              e.session.lowestOfferedW,
              e.session.chain,
              e.session.evidence,
            ]),
        );
        const published = await outbox(id);
        expect(published.map((m) => m.topic)).toEqual(expected.map(() => 'signals.v1'));
        for (const m of published) expect(contracts.check('signals.v1', m.value)).toMatchObject({ ok: true });
        expect(published.map((m) => (m.value as SignalEventV1).seq)).toEqual(expected.map((_, i) => i + 1));
      },
    );

    it('a redelivered batch adds no outbox rows and no read-model rows', async () => {
      const { store, outbox } = harness();
      const id = nextId();
      const messages = await powerQueue(id, '2.0.1');
      await feed(store, messages);
      const before = {
        rows: await store.sessionPower({ ...RANGE, chargerId: id, limit: 100 }),
        out: await outbox(id),
      };
      expect(await feed(store, messages)).toMatchObject({ emitted: 0 });
      await feed(store, messages.slice(10));
      expect(await store.sessionPower({ ...RANGE, chargerId: id, limit: 100 })).toEqual(before.rows);
      expect(await outbox(id)).toHaveLength(before.out.length);
    });

    it('rolls back the aggregate, the outbox and the read model together', async () => {
      const { store, outbox } = harness();
      const id = nextId() as ChargerId;
      const [event] = oracle(await powerQueue(id, '1.6', 1));
      if (!event) throw new Error('no summary');
      const r = await store.run(async (tx) => {
        await tx.savePower({ ...emptyStationPower(id), lastSeq: 3 }, 0);
        await tx.appendToOutbox(id, [event]);
        await tx.project(id, [event]);
        return err('boom');
      });
      expect(r).toEqual(err('boom'));
      expect(await store.run(async (tx) => ok(await tx.loadPower(id)))).toEqual(ok(null));
      expect(await outbox(id)).toEqual([]);
      expect(await store.sessionPower({ ...RANGE, chargerId: id, limit: 10 })).toEqual([]);
    });

    it('of two overlapping saves at one version, exactly one wins, and only its outbox is kept', async () => {
      const { store, outbox } = harness();
      const id = nextId() as ChargerId;
      const [event] = oracle(await powerQueue(id, '1.6', 1));
      if (!event) throw new Error('no summary');
      const save = (lastSeq: number) =>
        store.run(async (tx) => {
          const saved = await tx.savePower({ ...emptyStationPower(id), lastSeq }, 0);
          if (!saved.ok) return saved;
          await new Promise((r) => setTimeout(r, 20));
          await tx.appendToOutbox(id, [{ ...event, seq: lastSeq }]);
          return ok(lastSeq);
        });
      const results = await Promise.all([save(1), save(2)]);
      const won = results.filter((x) => x.ok);
      expect(won).toHaveLength(1);
      const published = await outbox(id);
      expect(published.map((m) => (m.value as SignalEventV1).seq)).toEqual([won[0]?.ok ? won[0].value : -1]);
    });

    it('filters by station and end time, newest first, up to the limit', async () => {
      const { store } = harness();
      const [a, b] = [nextId(), nextId()];
      await feed(store, await powerQueue(a, '1.6'));
      await feed(store, await powerQueue(b, '2.0.1'));
      const all = await store.sessionPower({ ...RANGE, limit: 1_000 });
      const mine = all.filter((r) => r.chargerId === a || r.chargerId === b);
      expect(mine).toHaveLength(10);
      const two = await store.sessionPower({ ...RANGE, chargerId: a, limit: 2 });
      expect(two.map((r) => r.chargerId)).toEqual([a, a]);
      expect(Date.parse(two[0]?.endedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(two[1]?.endedAt ?? ''));
      const first = (await store.sessionPower({ ...RANGE, chargerId: a, limit: 10 })).at(-1);
      expect(
        await store.sessionPower({
          from: first?.endedAt ?? '',
          to: first?.endedAt ?? '',
          chargerId: a,
          limit: 10,
        }),
      ).toEqual([]);
      // The summary reads the whole window, however large: no limit of the store's own truncates it.
      const summary = await powerQueries(store).summary({ ...RANGE, chargerId: a });
      expect(summary.sessions).toBe(5);
      expect(summary).toEqual(
        summarisePower(await store.sessionPower({ ...RANGE, chargerId: a, limit: 1_000 })),
      );
    });
  });
};
