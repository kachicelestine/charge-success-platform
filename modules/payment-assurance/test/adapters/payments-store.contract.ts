import { type ChargerId, ok } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  assurePayments,
  flushAllPayments,
  tickQuietStations,
} from '../../src/application/commands/assure-payments.ts';
import type { FindingsReadModel } from '../../src/application/ports/findings-read-model.ts';
import type { PaymentsUnitOfWork } from '../../src/application/ports/payments-store.ts';
import { summariseFindingCounts, summariseFindings } from '../../src/application/queries/payment-summary.ts';
import type { PaymentInput } from '../../src/domain/station-payments.ts';
import { emptyStationPayments } from '../../src/domain/station-payments.ts';
import {
  attempt,
  capture,
  FLUSH,
  hold,
  MIN,
  P,
  refund,
  release,
  SEC,
  session,
  T0,
  tick,
} from '../support.ts';

export type PaymentsStoreHarness = {
  readonly store: PaymentsUnitOfWork & FindingsReadModel;
  outboxCount(chargerId: string): Promise<number>;
  /** Makes a station look unchanged for `ms` more of the store's real time. */
  age(chargerId: string, ms: number): Promise<void>;
};

const RANGE = { from: new Date(T0 - 86_400_000).toISOString(), to: new Date(T0 + 86_400_000).toISOString() };
let n = 0;
const nextId = () => `CP-PS-${++n}` as ChargerId;

/** One station's hour: a driver charged for nothing, one held and never released, one billed right. */
const hour = (id: ChargerId): PaymentInput[] => [
  hold(`${id}-p1`, 0, 5_000, `${id}-t1`),
  attempt({
    id: `${id}-a1`,
    token: `${id}-t1`,
    sessionId: `${id}-s1`,
    startedMs: 10 * SEC,
    decidedMs: 4 * MIN,
    status: 'Failed',
    reason: 'NoEnergyDelivered',
  }),
  session(`${id}-s1`, `${id}-a1`, 20 * SEC, 4 * MIN, 0),
  capture(`${id}-p1`, 5 * MIN, 5_000),
  hold(`${id}-p2`, 6 * MIN, 5_000, `${id}-t2`, 2),
  attempt({
    id: `${id}-a2`,
    evseId: 2,
    token: `${id}-t2`,
    startedMs: 6 * MIN + 10 * SEC,
    decidedMs: 8 * MIN,
    status: 'Failed',
    reason: 'NoTransaction',
  }),
  hold(`${id}-p3`, 10 * MIN, 5_000, `${id}-t3`),
  attempt({
    id: `${id}-a3`,
    token: `${id}-t3`,
    sessionId: `${id}-s3`,
    startedMs: 10 * MIN + 10 * SEC,
    decidedMs: 12 * MIN,
    status: 'Succeeded',
    energyWh: 400,
  }),
  session(`${id}-s3`, `${id}-a3`, 10 * MIN + 20 * SEC, 30 * MIN, 12_000),
  capture(`${id}-p3`, 31 * MIN, 3_600),
  release(`${id}-p3`, 31 * MIN, 1_400),
];

export const paymentsStoreContract = (name: string, harness: () => PaymentsStoreHarness) =>
  describe(`payments store contract: ${name}`, () => {
    it('saves the aggregate, the outbox and the read model together; a replay changes nothing', async () => {
      const { store, outboxCount } = harness();
      const id = nextId();
      const run = assurePayments({ uow: store, policy: P });
      const inputs = hour(id);
      const none = { late: 0, refused: 0 };
      expect(await run({ chargerId: id, inputs: [...inputs, tick(60 * MIN)] })).toEqual(
        ok({ emitted: 2, ...none }),
      );
      expect(await outboxCount(id)).toBe(2);
      // The same batch again: every fact a duplicate, every seq already applied.
      expect(await run({ chargerId: id, inputs })).toEqual(ok({ emitted: 0, ...none }));
      // A later tick re-checks the due holds from the stored state: the same answers emit nothing.
      expect(await run({ chargerId: id, inputs: [tick(90 * MIN)] })).toEqual(ok({ emitted: 0, ...none }));
      const findings = await store.findings({ ...RANGE, chargerId: id, limit: 10 });
      expect(findings.map((f) => [f.paymentRef, f.kind, f.status])).toEqual([
        [`${id}-p2`, 'StaleHold', 'Open'],
        [`${id}-p1`, 'ChargedForFailedAttempt', 'Open'],
      ]);
    });

    it('keeps only the latest revision, and filters by kind, status and charger', async () => {
      const { store } = harness();
      const id = nextId();
      const run = assurePayments({ uow: store, policy: P });
      await run({ chargerId: id, inputs: [...hour(id), tick(60 * MIN)] });
      await run({ chargerId: id, inputs: [refund(`${id}-p1`, 2 * 60 * MIN, 5_000)] });
      const all = await store.findings({ ...RANGE, chargerId: id, limit: 10 });
      expect(all.find((f) => f.paymentRef === `${id}-p1`)).toMatchObject({ status: 'Resolved', revision: 2 });
      expect(
        (await store.findings({ ...RANGE, chargerId: id, status: 'Open', limit: 10 })).map((f) => f.kind),
      ).toEqual(['StaleHold']);
      expect(
        (await store.findings({ ...RANGE, chargerId: id, kind: 'ChargedForFailedAttempt', limit: 10 }))
          .length,
      ).toBe(1);
      expect(await store.findings({ ...RANGE, chargerId: 'nobody', limit: 10 })).toEqual([]);
    });

    it('counts agree with the findings they count', async () => {
      const { store } = harness();
      const id = nextId();
      await assurePayments({ uow: store, policy: P })({
        chargerId: id,
        inputs: [...hour(id), tick(60 * MIN)],
      });
      const counted = summariseFindingCounts(await store.counts({ ...RANGE, chargerId: id }));
      expect(counted).toEqual(
        summariseFindings(await store.findings({ ...RANGE, chargerId: id, limit: 100 })),
      );
      expect(counted.atIssue).toEqual([{ currency: 'GBP', refundMinor: 5_000, releaseMinor: 5_000 }]);
    });

    it('a stale version is a conflict, and nothing of the losing transaction is kept', async () => {
      const { store, outboxCount } = harness();
      const id = nextId();
      const r = await store.run(async (tx) => {
        await tx.appendToOutbox(id, []);
        return tx.savePayments({ ...emptyStationPayments(id), version: 0 }, 3);
      });
      expect(r).toEqual({ ok: false, error: { kind: 'ConcurrencyConflict', chargerId: id } });
      expect(await outboxCount(id)).toBe(0);
    });

    it('a quiet station with a hold to check is ticked past its deadline; a flush checks the rest', async () => {
      const { store, age } = harness();
      const id = nextId();
      // Its last event is the capture at 5 minutes; the hold is due at 4 + 15 minutes.
      await assurePayments({ uow: store, policy: P })({ chargerId: id, inputs: hour(id).slice(0, 4) });
      expect((await store.quietStations(P.quietForMs)).map((q) => q.chargerId)).not.toContain(id);
      await age(id, P.quietForMs);
      const quiet = (await store.quietStations(P.quietForMs)).find((q) => q.chargerId === id);
      expect(quiet?.clock).toBe(T0 + 5 * MIN);
      const ticked = await tickQuietStations({ uow: store, policy: P })();
      expect(ticked.ok).toBe(true);
      expect((await store.findings({ ...RANGE, chargerId: id, limit: 10 })).map((f) => f.kind)).toEqual([
        'ChargedForFailedAttempt',
      ]);
      // Checked: nothing left to tick, however long it stays quiet.
      await age(id, P.quietForMs);
      expect((await store.quietStations(P.quietForMs)).map((q) => q.chargerId)).not.toContain(id);
      expect(await store.stations()).toContain(id);
      expect((await flushAllPayments({ uow: store, policy: P })()).ok).toBe(true);
    });

    it('a station that stays quiet keeps moving: an unmatched hold is reached in three quiet periods', async () => {
      const { store, age } = harness();
      const id = nextId();
      await assurePayments({ uow: store, policy: P })({
        chargerId: id,
        inputs: [hold(`${id}-p9`, 0, 5_000, null, 4)], // no attempt will come: due an hour on
      });
      for (const period of [0, 1, 2]) {
        await age(id, P.quietForMs);
        const quiet = (await store.quietStations(P.quietForMs)).find((q) => q.chargerId === id);
        expect(quiet?.clock).toBe(T0 + period * P.quietForMs);
        expect((await tickQuietStations({ uow: store, policy: P })()).ok).toBe(true);
      }
      expect((await store.findings({ ...RANGE, chargerId: id, limit: 10 })).map((f) => f.kind)).toEqual([
        'StaleHold',
      ]);
      await age(id, P.quietForMs);
      expect((await store.quietStations(P.quietForMs)).map((q) => q.chargerId)).not.toContain(id);
    });

    it('pages findings in code-point order, as Postgres COLLATE "C" does', async () => {
      const { store } = harness();
      const id = nextId();
      await assurePayments({ uow: store, policy: P })({
        chargerId: id,
        inputs: [hold('\uE000', 0, 5_000, null, 3), hold('\u{10000}', 0, 5_000, null, 4), FLUSH],
      });
      const page = await store.findings({ ...RANGE, chargerId: id, limit: 1 });
      expect(page.map((f) => f.paymentRef)).toEqual(['\u{10000}']);
    });

    it('two holds whose charger and reference run together alike keep their own findings', async () => {
      const { store } = harness();
      const id = nextId();
      const other = `${id}:1` as ChargerId;
      const run = assurePayments({ uow: store, policy: P });
      await run({ chargerId: other, inputs: [hold('x', 0, 5_000, null, 3), FLUSH] });
      await run({ chargerId: id, inputs: [hold('1:x', 0, 5_000, null, 3), FLUSH] });
      const ids = async (chargerId: ChargerId) =>
        (await store.findings({ ...RANGE, chargerId, limit: 10 })).map((f) => f.findingId);
      expect(await ids(other)).toEqual([`${other}/x`]);
      expect(await ids(id)).toEqual([`${id}/1:x`]);
    });
  });
