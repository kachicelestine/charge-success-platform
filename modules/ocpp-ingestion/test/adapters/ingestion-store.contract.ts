import { type ChargerId, err, ok, ChargerId as toChargerId, unwrap } from '@csp/shared-kernel';
import { offlineCharger } from '@csp/testing';
import { describe, expect, it } from 'vitest';
import { toEvidenceFrame } from '../../src/adapters/inbound/frame-record-mapper.ts';
import type { EvidenceFrame, IngestionUnitOfWork } from '../../src/application/ports/ingestion-store.ts';
import { emptyFrameStream } from '../../src/domain/frame-stream.ts';
import { run } from '../support.ts';

/** What the suite needs to observe a store, beyond its port. Counts are per charger. */
export type IngestionStoreHarness = {
  readonly uow: IngestionUnitOfWork;
  outboxCount(chargerId: string): Promise<number>;
  evidenceCount(chargerId: string): Promise<number>;
};

let n = 0;
/** A real aggregate, its events and its evidence, from a simulated boot. Unique charger per call. */
const sample = async () => {
  const id = `CP-CONTRACT-${++n}`;
  const sim = offlineCharger({ chargerId: id, version: '2.0.1', start: '2026-01-05T06:00:00.000Z' });
  await sim.charger.connect();
  await sim.charger.boot();
  await sim.charger.heartbeat();
  const records = sim.recorder.records;
  const { stream, events } = run(id, records);
  const evidence = records.map(toEvidenceFrame).filter((f): f is EvidenceFrame => f !== null);
  return { chargerId: unwrap(toChargerId(id)) as ChargerId, stream, events, evidence };
};

/**
 * The IngestionUnitOfWork contract. It runs against the in-memory fake (unit tests) and against
 * Postgres (integration tests), so the fake the application tests rely on cannot drift.
 */
export const ingestionStoreContract = (name: string, harness: () => IngestionStoreHarness) => {
  describe(`IngestionUnitOfWork contract: ${name}`, () => {
    it('loads nothing for an unknown charger', async () => {
      const { uow } = harness();
      const r = await uow.run(async (tx) => ok(await tx.loadStream('CP-NOBODY' as ChargerId)));
      expect(r).toEqual(ok(null));
    });

    it('creates at expected version 0 and loads the whole aggregate back at version 1', async () => {
      const { uow } = harness();
      const s = await sample();
      expect(await uow.run((tx) => tx.saveStream(s.stream, 0))).toEqual(ok(undefined));
      const loaded = await uow.run(async (tx) => ok(await tx.loadStream(s.chargerId)));
      expect(loaded).toEqual(ok({ ...s.stream, version: 1 }));
    });

    it('rejects a stale version, a duplicate create and an update of a missing aggregate', async () => {
      const { uow } = harness();
      const s = await sample();
      await uow.run((tx) => tx.saveStream(s.stream, 0));
      await uow.run((tx) => tx.saveStream({ ...s.stream, version: 1 }, 1));
      const conflict = { ok: false, error: { kind: 'ConcurrencyConflict', chargerId: s.chargerId } };
      expect(await uow.run((tx) => tx.saveStream(s.stream, 0))).toEqual(conflict);
      expect(await uow.run((tx) => tx.saveStream(s.stream, 1))).toEqual(conflict);
      const missing = emptyFrameStream(`${s.chargerId}-X` as ChargerId);
      expect(await uow.run((tx) => tx.saveStream(missing, 3))).toMatchObject({ ok: false });
    });

    it('commits aggregate, evidence and outbox together', async () => {
      const h = harness();
      const s = await sample();
      const r = await h.uow.run(async (tx) => {
        await tx.storeEvidence(s.chargerId, s.evidence);
        await tx.appendToOutbox(s.events);
        return tx.saveStream(s.stream, 0);
      });
      expect(r.ok).toBe(true);
      expect(await h.outboxCount(s.chargerId)).toBe(s.events.length);
      expect(await h.evidenceCount(s.chargerId)).toBe(s.evidence.length);
    });

    it('rolls everything back when the work returns an error', async () => {
      const h = harness();
      const s = await sample();
      const r = await h.uow.run(async (tx) => {
        await tx.storeEvidence(s.chargerId, s.evidence);
        await tx.appendToOutbox(s.events);
        await tx.saveStream(s.stream, 0);
        return err('NoThanks');
      });
      expect(r).toEqual(err('NoThanks'));
      expect(await h.uow.run(async (tx) => ok(await tx.loadStream(s.chargerId)))).toEqual(ok(null));
      expect(await h.outboxCount(s.chargerId)).toBe(0);
      expect(await h.evidenceCount(s.chargerId)).toBe(0);
    });

    it('rolls everything back when the work throws', async () => {
      const h = harness();
      const s = await sample();
      await expect(
        h.uow.run(async (tx) => {
          await tx.appendToOutbox(s.events);
          await tx.saveStream(s.stream, 0);
          throw new Error('bug');
        }),
      ).rejects.toThrow('bug');
      expect(await h.uow.run(async (tx) => ok(await tx.loadStream(s.chargerId)))).toEqual(ok(null));
      expect(await h.outboxCount(s.chargerId)).toBe(0);
    });
  });
};
