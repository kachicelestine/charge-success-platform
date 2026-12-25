import { createContractValidator, type OcppFrameRecordV1 } from '@csp/event-contracts';
import { fnv1a64 } from '@csp/shared-kernel';
import { offlineCharger } from '@csp/testing';
import { describe, expect, it } from 'vitest';
import {
  createFramesBatchHandler,
  DEFAULT_INGESTION_POLICY,
  InMemoryIngestionStore,
  ingestFrames,
  silentObserver,
  simulatedTokenHasher,
  toChargerEventV1,
} from '../../src/index.ts';

const setup = () => {
  const store = new InMemoryIngestionStore();
  const ingest = ingestFrames({
    uow: store,
    tokens: simulatedTokenHasher((raw) => `h_${fnv1a64(raw)}`),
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

describe('vehicle IDs (ADR 0013)', () => {
  // The RFC 9542 documentation block: a simulated address under no real vendor's prefix.
  const ADDRESS = '00005E005301';
  const universal = { idType: 'MacAddress', administration: 'Universal', prefix: '00-00-5E' };
  const START = '2026-01-05T08:00:00Z';
  const ingestAll = async (records: readonly OcppFrameRecordV1[]) => {
    const { store, handle } = setup();
    await handle(records.map((r) => ({ key: r.chargerId, value: JSON.stringify(r) })));
    return store;
  };
  const authorizations = (store: InMemoryIngestionStore) =>
    store.outbox.flatMap((e) => (e.type === 'AuthorizationResolved' ? [e.data] : []));

  it('1.6: publishes the car’s signature on both authorizations, and keeps no address anywhere', async () => {
    const sim = offlineCharger({ chargerId: 'CP-9', version: '1.6', start: START });
    await sim.charger.connect();
    await sim.charger.boot();
    await sim.charger.status(1, 'Preparing');
    await sim.charger.authorize(`VID:${ADDRESS}`);
    await sim.charger.startTransaction(1, `VID:${ADDRESS}`, 0);
    const store = await ingestAll(sim.recorder.records);
    const resolved = authorizations(store);
    expect(resolved.map((d) => [d.via, d.vehicle])).toEqual([
      ['Authorize', universal],
      ['StartTransaction', universal],
    ]);
    // One car, one pseudonym: the two authorizations carry the same token hash.
    expect(new Set(resolved.map((d) => d.tokenHash)).size).toBe(1);
    expect(JSON.stringify(store.evidence)).not.toContain(ADDRESS);
    expect(JSON.stringify(store.outbox)).not.toContain(ADDRESS);
    const contracts = createContractValidator();
    for (const e of store.outbox)
      expect(contracts.check('charger-events.v1', toChargerEventV1(e))).toMatchObject({ ok: true });
  });

  it('2.0.1: reads a token of type MacAddress on Authorize and on TransactionEvent', async () => {
    const sim = offlineCharger({ chargerId: 'CP-9', version: '2.0.1', start: START });
    await sim.charger.connect();
    await sim.charger.boot();
    await sim.charger.status(1, 'Preparing');
    await sim.charger.authorize('00:00:5E:00:53:01', 'MacAddress');
    await sim.charger.startTransaction(1, '00:00:5E:00:53:01', 0, 'MacAddress');
    const store = await ingestAll(sim.recorder.records);
    expect(authorizations(store).map((d) => [d.via, d.vehicle])).toEqual([
      ['Authorize', universal],
      ['TransactionEvent', universal],
    ]);
    expect(JSON.stringify(store.evidence)).not.toMatch(/00:00:5E:00:53:01|00005E005301/);
  });

  it('a token that is not a vehicle ID publishes no vehicle field at all', async () => {
    const sim = offlineCharger({ chargerId: 'CP-9', version: '1.6', start: START });
    await sim.charger.connect();
    await sim.charger.boot();
    await sim.charger.status(1, 'Preparing');
    await sim.charger.authorize('TAG-1');
    const store = await ingestAll(sim.recorder.records);
    const [resolved] = authorizations(store);
    expect(resolved).toBeDefined();
    expect(Object.hasOwn(resolved as object, 'vehicle')).toBe(false);
  });

  it('a replay of the stored evidence publishes exactly what the live run did', async () => {
    const sim = offlineCharger({ chargerId: 'CP-9', version: '1.6', start: START });
    await sim.charger.connect();
    await sim.charger.boot();
    await sim.charger.status(1, 'Preparing');
    await sim.charger.authorize('VID:02005E005301'); // locally administered
    await sim.charger.startTransaction(1, 'TAG-2', 0);
    const live = await ingestAll(sim.recorder.records);
    expect(live.evidence).toHaveLength(sim.recorder.records.length);
    const stored = sim.recorder.records.map((r, i) =>
      r.kind === 'Frame' ? { ...r, raw: live.evidence[i]?.frame.raw ?? r.raw } : r,
    );
    expect(JSON.stringify(stored)).not.toContain('02005E005301');
    const replay = await ingestAll(stored);
    expect(replay.outbox).toEqual(live.outbox);
    expect(replay.evidence).toEqual(live.evidence);
    expect(authorizations(live)[0]?.vehicle).toEqual({
      idType: 'MacAddress',
      administration: 'Local',
      prefix: null,
    });
  });
});
