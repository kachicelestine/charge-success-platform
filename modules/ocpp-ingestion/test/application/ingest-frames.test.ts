import { createContractValidator } from '@csp/event-contracts';
import { fnv1a64 } from '@csp/shared-kernel';
import { offlineCharger } from '@csp/testing';
import { describe, expect, it } from 'vitest';
import {
  createFramesBatchHandler,
  DEFAULT_INGESTION_POLICY,
  InMemoryIngestionStore,
  ingestFrames,
  silentObserver,
  toChargerEventV1,
} from '../../src/index.ts';

const setup = () => {
  const store = new InMemoryIngestionStore();
  const ingest = ingestFrames({
    uow: store,
    tokens: { hash: (raw) => `h_${fnv1a64(raw)}` },
    observer: silentObserver,
    policy: DEFAULT_INGESTION_POLICY,
  });
  const handle = createFramesBatchHandler({ ingest, contracts: createContractValidator() });
  return { store, handle };
};

describe('ingestFrames use case + batch handler', () => {
  it('persists the stream, evidence and outbox atomically; outbox events satisfy the contract', async () => {
    const sim = offlineCharger({ chargerId: 'CP-9', version: '1.6', start: '2026-01-05T08:00:00Z' });
    await sim.charger.connect();
    await sim.charger.boot();
    await sim.charger.status(1, 'Available');
    const { store, handle } = setup();
    const stats = await handle(
      sim.recorder.records.map((r) => ({ key: r.chargerId, value: JSON.stringify(r) })),
    );
    expect(stats).toMatchObject({ published: 3, invalid: 0, chargers: 1 });
    expect(store.streams.get('CP-9' as never)?.version).toBe(1);
    expect(store.evidence).toHaveLength(sim.recorder.records.length);
    const contracts = createContractValidator();
    for (const e of store.outbox)
      expect(contracts.check('charger-events.v1', toChargerEventV1(e))).toMatchObject({ ok: true });
  });

  it('is idempotent when the same batch is delivered twice', async () => {
    const sim = offlineCharger({ chargerId: 'CP-9', version: '2.0.1', start: '2026-01-05T08:00:00Z' });
    await sim.charger.connect();
    await sim.charger.status(1, 'Preparing');
    const { store, handle } = setup();
    const batch = sim.recorder.records.map((r) => ({ key: r.chargerId, value: JSON.stringify(r) }));
    await handle(batch);
    const first = store.outbox.length;
    await handle(batch);
    expect(store.outbox.length).toBe(first);
  });

  it('counts contract violations without failing the batch', async () => {
    const { handle } = setup();
    const stats = await handle([
      { key: 'x', value: '{"v":1}' },
      { key: 'x', value: 'nope' },
    ]);
    expect(stats).toMatchObject({ invalid: 2, published: 0 });
  });
});
