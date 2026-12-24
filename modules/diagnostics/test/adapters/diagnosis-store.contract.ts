import { type ChargerId, err, ok } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import { InMemoryDiagnosisStore } from '../../src/adapters/outbound/in-memory-diagnosis-store.ts';
import { diagnose, flushAll } from '../../src/application/commands/diagnose.ts';
import type { DiagnosisReadModel } from '../../src/application/ports/diagnosis-read-model.ts';
import type { DiagnosisUnitOfWork } from '../../src/application/ports/diagnosis-store.ts';
import { summariseCounts, summariseFailures } from '../../src/application/queries/attribution-summary.ts';
import { ATTRIBUTION_POLICY_V1, ATTRIBUTION_POLICY_V2 } from '../../src/domain/attribution-policy.ts';
import {
  applyInput,
  type DiagnosisInput,
  emptyStationDiagnosis,
  type NumberedEvent,
} from '../../src/domain/station-diagnosis.ts';
import {
  attempt,
  booted,
  chargingState,
  ended,
  MIN,
  SEC,
  started,
  status,
  supplyOf,
  T0,
  tick,
} from '../support.ts';

export type DiagnosisStoreHarness = {
  readonly store: DiagnosisUnitOfWork & DiagnosisReadModel;
  outboxCount(chargerId: string): Promise<number>;
};

const P = ATTRIBUTION_POLICY_V1;
const RANGE = { from: new Date(T0 - 86_400_000).toISOString(), to: new Date(T0 + 86_400_000).toISOString() };
let n = 0;
const nextId = () => `CP-DS-${++n}` as ChargerId;

/** One station's day: a power cut, a charger fault, an unplug a late status explains, a lone plug-in. */
const day = (id: ChargerId) => {
  const a = (k: number, reason: string, o: Parameters<typeof attempt>[1] = {}) =>
    attempt(reason, { id: `${id}#a${k}`, ...o });
  const power = a(1, 'StationRebooted', { decidedMs: 60 * SEC, evidence: [1] });
  const fault = a(2, 'ConnectorFaulted', { evseId: 2, startedMs: 5 * MIN, decidedMs: 6 * MIN });
  const unplug = a(3, 'StoppedBeforeThreshold', { startedMs: 20 * MIN, decidedMs: 21 * MIN });
  const lone = a(4, 'NoTransaction', { evseId: 2, startedMs: 30 * MIN, decidedMs: 31 * MIN });
  const fact = (f: ReturnType<typeof tick>): DiagnosisInput => ({ kind: 'Fact', fact: f });
  const failed = (seq: number, x: ReturnType<typeof attempt>): DiagnosisInput => ({
    kind: 'Attempt',
    seq,
    at: x.decidedAt,
    failed: x,
  });
  const first: DiagnosisInput[] = [
    fact(started(10 * SEC, 1, `${id}-tx1`)),
    fact(booted(60 * SEC, 'PowerUp')),
    fact(ended(61 * SEC, `${id}-tx1`, 'PowerLoss')),
    failed(1, power),
    fact(
      status(5 * MIN + 30 * SEC, 2, 'Faulted', { errorCode: 'HighTemperature', vendorErrorCode: 'CX003' }),
    ),
    failed(2, fault),
    fact(started(20 * MIN + 10 * SEC, 1, `${id}-tx2`)),
    fact(ended(21 * MIN, `${id}-tx2`, 'EVDisconnected')),
    failed(3, unplug),
    failed(4, lone),
    fact(tick(25 * MIN)),
  ];
  // An offline-queued status arrives late: the car had suspended charging before the unplug.
  const late: DiagnosisInput[] = [
    fact(status(20 * MIN + 40 * SEC, 1, 'Occupied', { suspension: 'SuspendedEV' })),
  ];
  return { first, late };
};

/** Domain events for one station, straight from the aggregate: a classification and its revision. */
const revisions = (
  id: ChargerId,
): { state: ReturnType<typeof emptyStationDiagnosis>; events: NumberedEvent[] } => {
  const { first, late } = day(id);
  let state = emptyStationDiagnosis(id);
  const events: NumberedEvent[] = [];
  for (const i of [...first, ...late]) {
    const r = applyInput(state, i, P);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
};

/**
 * A station under attribution/v2 holding a supply verdict, a case answered by it, and a case decided
 * before its verdict came (still waiting for it).
 */
export const withSupplies = (id: ChargerId) => {
  const drained = (k: number, t0: number) => {
    const tx = `${id}-d${k}`;
    const facts = [
      started(t0 + 5 * SEC, 1, tx),
      chargingState(t0 + 20 * SEC, tx, 'SuspendedEVSE'),
      ended(t0 + 60 * SEC, tx, 'Local'),
    ];
    const a = attempt('NoEnergyDelivered', { id: `${id}#d${k}`, startedMs: t0, decidedMs: t0 + 60 * SEC });
    return { facts, end: facts[2] as ReturnType<typeof ended>, a };
  };
  const one = drained(1, 0);
  const two = drained(2, 30 * MIN);
  const fact = (f: ReturnType<typeof tick>): DiagnosisInput => ({ kind: 'Fact', fact: f });
  const inputs: DiagnosisInput[] = [
    ...one.facts.map(fact),
    { kind: 'Supply', seq: 1, supply: supplyOf(one.end, 'Exhausted') },
    { kind: 'Attempt', seq: 1, at: one.a.decidedAt, failed: one.a },
    ...two.facts.map(fact),
    { kind: 'Attempt', seq: 2, at: two.a.decidedAt, failed: two.a },
    fact(tick(30 * MIN + 60 * SEC + 2 * MIN + (ATTRIBUTION_POLICY_V2.supplyWaitMs ?? 0))),
  ];
  let state = emptyStationDiagnosis(id);
  for (const i of inputs) state = applyInput(state, i, ATTRIBUTION_POLICY_V2).state;
  return state;
};

/**
 * The DiagnosisUnitOfWork + DiagnosisReadModel contract, run against the in-memory fake and against
 * Postgres. Read-model answers are compared with an in-memory oracle fed the same inputs.
 */
export const diagnosisStoreContract = (name: string, harness: () => DiagnosisStoreHarness) => {
  describe(`Diagnosis store contract: ${name}`, () => {
    it('creates, loads back at version 1, and rejects stale or duplicate saves', async () => {
      const { store } = harness();
      const id = nextId();
      const { state } = revisions(id);
      const s = { ...state, version: 0 };
      expect(await store.run((tx) => tx.saveDiagnosis(s, 0))).toEqual(ok(undefined));
      expect(await store.run(async (tx) => ok(await tx.loadDiagnosis(id)))).toEqual(ok({ ...s, version: 1 }));
      expect(await store.run((tx) => tx.saveDiagnosis(s, 0))).toMatchObject({ ok: false });
      expect(await store.run((tx) => tx.saveDiagnosis({ ...s, version: 1 }, 1))).toEqual(ok(undefined));
      expect(await store.run((tx) => tx.saveDiagnosis(s, 1))).toMatchObject({ ok: false });
      expect(await store.run((tx) => tx.saveDiagnosis(emptyStationDiagnosis(nextId()), 4))).toMatchObject({
        ok: false,
      });
      expect(await store.stations()).toContain(id);
    });

    it('keeps supply verdicts and what a case still waits for across a save', async () => {
      const { store } = harness();
      const id = nextId();
      const state = { ...withSupplies(id), version: 0 };
      expect(state.supplies).toHaveLength(1);
      expect(state.cases.map((c) => c.awaitingSupply.length)).toEqual([0, 1]);
      expect(await store.run((tx) => tx.saveDiagnosis(state, 0))).toEqual(ok(undefined));
      expect(await store.run(async (tx) => ok(await tx.loadDiagnosis(id)))).toEqual(
        ok({ ...state, version: 1 }),
      );
    });

    it('of two overlapping saves at the same version, exactly one wins and only its outbox is kept', async () => {
      const h = harness();
      const id = nextId();
      const { state, events } = revisions(id);
      expect(await h.store.run((tx) => tx.saveDiagnosis({ ...state, version: 0 }, 0))).toEqual(ok(undefined));
      const save = () =>
        h.store.run(async (tx) => {
          const s = await tx.loadDiagnosis(id);
          if (!s) throw new Error('missing');
          await tx.appendToOutbox(id, events);
          const saved = await tx.saveDiagnosis(s, 1);
          await new Promise((resolve) => setTimeout(resolve, 20)); // commit later, while the other one runs
          return saved;
        });
      const results = await Promise.all([save(), save()]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toMatchObject([{ error: { kind: 'ConcurrencyConflict' } }]);
      expect(await h.outboxCount(id)).toBe(events.length);
    });

    it('rolls back aggregate, outbox and projection on error', async () => {
      const h = harness();
      const id = nextId();
      const { state, events } = revisions(id);
      const r = await h.store.run(async (tx) => {
        await tx.saveDiagnosis({ ...state, version: 0 }, 0);
        await tx.appendToOutbox(id, events);
        await tx.project(id, events);
        return err('Abort');
      });
      expect(r).toEqual(err('Abort'));
      expect(await h.store.run(async (tx) => ok(await tx.loadDiagnosis(id)))).toEqual(ok(null));
      expect(await h.outboxCount(id)).toBe(0);
      expect(await h.store.failures({ ...RANGE, chargerId: id, limit: 10 })).toEqual([]);
    });

    it('a projected answer is only ever replaced by a later revision', async () => {
      const { store } = harness();
      const id = nextId();
      const { events } = revisions(id);
      const reclassified = events.filter((e) => e.type === 'FailureReclassified');
      expect(reclassified).toHaveLength(1);
      const attemptId = reclassified[0]?.failure.attempt.attemptId;
      const classified = events.filter(
        (e) => e.failure.attempt.attemptId === attemptId && e.type === 'FailureClassified',
      );
      await store.run(async (tx) => ok(await tx.project(id, reclassified)));
      await store.run(async (tx) => ok(await tx.project(id, classified))); // a stale redelivery
      const views = await store.failures({ ...RANGE, chargerId: id, limit: 10 });
      expect(views.map((v) => [v.attemptId, v.revision, v.domain])).toEqual([[attemptId, 2, 'Vehicle']]);
    });

    it('answers every query like the oracle, reclassification included; redelivery changes nothing', async () => {
      const h = harness();
      const oracle = new InMemoryDiagnosisStore();
      const a = nextId();
      const b = nextId();
      // Built once: the builders number facts as they go, so both stores must get the same inputs.
      const days = new Map([a, b].map((id) => [id, day(id)]));
      for (const store of [oracle, h.store]) {
        const deps = { uow: store, policy: P };
        for (const [id, { first, late }] of days) {
          await diagnose(deps)({ chargerId: id, inputs: first });
          await diagnose(deps)({ chargerId: id, inputs: late });
          await diagnose(deps)({ chargerId: id, inputs: first }); // redelivery is a no-op
        }
        await flushAll(deps)();
      }
      const all = await h.store.failures({ ...RANGE, chargerId: a, limit: 50 });
      expect(all.map((v) => [v.attemptId, v.domain, v.revision])).toEqual([
        [`${a}#a4`, 'Unknown', 1],
        [`${a}#a3`, 'Vehicle', 2],
        [`${a}#a2`, 'Charger', 1],
        [`${a}#a1`, 'Power', 1],
      ]);
      for (const id of [a, b]) {
        const r = { ...RANGE, chargerId: id };
        expect(await h.store.failures({ ...r, limit: 50 })).toEqual(
          await oracle.failures({ ...r, limit: 50 }),
        );
        expect(await h.store.failures({ ...r, domain: 'Charger', limit: 50 })).toEqual(
          await oracle.failures({ ...r, domain: 'Charger', limit: 50 }),
        );
        expect(await h.store.failures({ ...r, limit: 2 })).toEqual(await oracle.failures({ ...r, limit: 2 }));
        // The report is counted in the store, never by loading the rows; it must say what the rows say.
        expect(await h.store.counts(r)).toEqual(await oracle.counts(r));
        expect(summariseCounts(await h.store.counts(r))).toEqual(
          summariseFailures(await h.store.failures({ ...r, limit: 50 })),
        );
        // [from, to): an attempt that starts exactly at `to` is outside.
        const to = new Date(T0 + 20 * MIN).toISOString();
        expect(await h.store.failures({ ...r, to, limit: 50 })).toEqual(
          await oracle.failures({ ...r, to, limit: 50 }),
        );
        expect(await h.outboxCount(id)).toBe(oracle.outbox.filter((m) => m.key === id).length);
      }
      expect(await h.outboxCount(a)).toBe(5); // four classifications and one reclassification
      const stations = await h.store.stations();
      expect(stations).toEqual(expect.arrayContaining([a, b]));
      expect([...stations].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))).toEqual(stations);
    });
  });
};
