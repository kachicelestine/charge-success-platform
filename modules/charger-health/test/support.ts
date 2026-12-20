import { createContractValidator } from '@csp/event-contracts';
import {
  createFramesBatchHandler,
  DEFAULT_INGESTION_POLICY,
  InMemoryIngestionStore,
  ingestFrames,
  silentObserver,
  toChargerEventV1,
} from '@csp/ocpp-ingestion';
import { fnv1a64 } from '@csp/shared-kernel';
import { type Behavior, type BehaviorContext, idle, offlineCharger, perform } from '@csp/testing';

const contracts = createContractValidator();

/**
 * A charger's day as `charger-events.v1` messages, through the real ingestion context: drivers
 * with quiet gaps, a dropped connection, and a station fault, so every port state accrues time.
 */
export const healthDay = async (chargerId: string, behaviors: readonly Behavior[]) => {
  const sim = offlineCharger({ chargerId, version: '1.6', start: '2026-01-05T22:30:00.000Z' });
  const c = sim.charger;
  const ctx: BehaviorContext = { meterWh: 0, n: 0 };
  await c.connect();
  await c.boot();
  await c.status(1, 'Available');
  await c.status(2, 'Available');
  for (const b of behaviors) {
    await idle(c, 1, ctx, 45);
    await perform(c, 1, b, ctx);
  }
  await c.disconnect();
  sim.clock.advance(40 * 60_000);
  await c.connect();
  await c.boot();
  await c.status(0, 'Faulted');
  await idle(c, 1, ctx, 90); // crosses UTC midnight: time splits across two days
  await c.status(0, 'Available');
  await idle(c, 1, ctx, 30);

  const store = new InMemoryIngestionStore();
  await createFramesBatchHandler({
    ingest: ingestFrames({
      uow: store,
      tokens: { hash: (raw) => `h_${fnv1a64(raw)}` },
      observer: silentObserver,
      policy: DEFAULT_INGESTION_POLICY,
    }),
    contracts,
  })(sim.recorder.records.map((r) => ({ key: r.chargerId, value: JSON.stringify(r) })));
  return store.outbox.map((e) => ({
    key: e.chargerId as string,
    value: JSON.stringify(toChargerEventV1(e)),
  }));
};
