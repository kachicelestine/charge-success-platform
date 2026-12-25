import { createContractValidator } from '@csp/event-contracts';
import {
  createFramesBatchHandler,
  DEFAULT_INGESTION_POLICY,
  InMemoryIngestionStore,
  ingestFrames,
  silentObserver,
  simulatedPseudonym,
  toChargerEventV1,
} from '@csp/ocpp-ingestion';
import { describe, expect, it } from 'vitest';
import {
  applyChargerEvents,
  chargingQueries,
  createChargerEventsBatchHandler,
  DEFAULT_POLICIES,
  InMemoryChargingStore,
} from '../../src/index.ts';
import { playBehaviors } from '../support.ts';

const contracts = createContractValidator();

describe('applyChargerEvents + queries', () => {
  it('projects attempts and answers FTCSR with the domain formula; outbox satisfies attempts.v1 and sessions.v1', async () => {
    const records = await playBehaviors('CP-APP', '1.6', [
      'success',
      'authRejected',
      'retryAfterRejection',
      'plugAndLeave',
    ]);
    const ingestion = new InMemoryIngestionStore();
    await createFramesBatchHandler({
      ingest: ingestFrames({
        uow: ingestion,
        tokens: { hash: (r) => r.length.toString(), pseudonym: simulatedPseudonym },
        observer: silentObserver,
        policy: DEFAULT_INGESTION_POLICY,
      }),
      contracts,
    })(records.map((r) => ({ key: r.chargerId, value: JSON.stringify(r) })));

    const store = new InMemoryChargingStore(DEFAULT_POLICIES.success.version);
    const handle = createChargerEventsBatchHandler({
      apply: applyChargerEvents({ uow: store, policies: DEFAULT_POLICIES }),
      contracts,
    });
    const messages = ingestion.outbox.map((e) => ({
      key: e.chargerId,
      value: JSON.stringify(toChargerEventV1(e)),
    }));
    await handle(messages);
    await handle(messages); // redelivery is a no-op

    const q = chargingQueries(store);
    const fleet = await q.fleet({ from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' });
    // success ✓ (first), authRejected ✗ (first), retry: rejected ✗ (first) then ✓ (retry), plugAndLeave ✗ (first)
    expect(fleet.counts).toEqual({ firstSucceeded: 1, firstFailed: 3, succeeded: 2, failed: 3, open: 0 });
    expect(fleet.ftcsr).toBe(0.25);
    expect(fleet.attemptSuccessRate).toBe(0.4);

    for (const m of store.outbox) expect(contracts.check(m.topic, m.value)).toMatchObject({ ok: true });
    const failed = await q.attempts({
      from: '2026-01-01T00:00:00Z',
      to: '2026-02-01T00:00:00Z',
      status: 'Failed',
      limit: 10,
    });
    expect(failed.map((a) => a.failureReason).sort()).toEqual([
      'AuthorizationRejected',
      'AuthorizationRejected',
      'NoTransaction',
    ]);
  });
});
