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
import { fnv1a64 } from '@csp/shared-kernel';
import {
  type Behavior,
  type BehaviorContext,
  idle,
  offlineCharger,
  perform,
  type SimVersion,
  type Supply,
} from '@csp/testing';

const contracts = createContractValidator();

/** Frames → `charger-events.v1` messages, through the real ingestion context. */
const ingest = async (records: readonly { chargerId: string }[]) => {
  const store = new InMemoryIngestionStore();
  await createFramesBatchHandler({
    ingest: ingestFrames({
      uow: store,
      tokens: { hash: (raw) => `h_${fnv1a64(raw)}`, pseudonym: simulatedPseudonym },
      observer: silentObserver,
      policy: DEFAULT_INGESTION_POLICY,
    }),
    contracts,
  })(records.map((r) => ({ key: r.chargerId, value: JSON.stringify(r) })));
  return store.outbox.map((e) => ({
    key: e.chargerId as string,
    value: JSON.stringify(toChargerEventV1(e)),
  }));
};

/**
 * A battery that back-to-back sessions drain: full power down to half charge, then less, then
 * nothing at a quarter. A test double, not the scenario's battery model.
 */
export const drainingSupply = (capacityWh = 16_000): Supply => {
  let wh = capacityWh;
  return {
    offeredW: () =>
      wh <= capacityWh / 4
        ? 0
        : Math.round(10_000 + 40_000 * Math.min(1, (wh - capacityWh / 4) / (capacityWh / 4))),
    draw: (w, ms) => {
      wh -= (w * ms) / 3_600_000;
    },
  };
};

/**
 * A queue at a station behind a draining battery, through the real ingestion context: drivers back
 * to back until the battery has nothing left, then one more who is turned away (`siteDepleted`).
 */
export const powerQueue = async (chargerId: string, version: SimVersion, drivers = 4) => {
  const sim = offlineCharger({ chargerId, version, start: '2026-01-05T17:00:00.000Z' });
  const c = sim.charger;
  const ctx: BehaviorContext = { meterWh: 0, n: 0, supply: drainingSupply() };
  await c.connect();
  await c.boot();
  await c.status(1, 'Available');
  for (let i = 0; i < drivers; i++) {
    await perform(c, 1, 'success', ctx);
    c.advance(60_000);
  }
  await perform(c, 1, 'siteDepleted', ctx);
  await idle(c, 1, ctx, 30);
  return ingest(sim.recorder.records);
};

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
      tokens: { hash: (raw) => `h_${fnv1a64(raw)}`, pseudonym: simulatedPseudonym },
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
