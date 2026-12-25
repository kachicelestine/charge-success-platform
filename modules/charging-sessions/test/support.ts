import { createContractValidator, type OcppFrameRecordV1 } from '@csp/event-contracts';
import {
  createFramesBatchHandler,
  DEFAULT_INGESTION_POLICY,
  InMemoryIngestionStore,
  ingestFrames,
  silentObserver,
  simulatedPseudonym,
  toChargerEventV1,
} from '@csp/ocpp-ingestion';
import { type ChargerId, fnv1a64 } from '@csp/shared-kernel';
import {
  type Behavior,
  type BehaviorContext,
  idle,
  offlineCharger,
  perform,
  type SimVersion,
} from '@csp/testing';
import { toObservation } from '../src/adapters/inbound/observation-mapper.ts';
import { countOutcome, emptyCounts } from '../src/domain/metrics.ts';
import type { Observation } from '../src/domain/observation.ts';
import { DEFAULT_POLICIES } from '../src/domain/policies.ts';
import {
  applyObservation,
  emptyStationActivity,
  type NumberedEvent,
  type StationActivity,
} from '../src/domain/station-activity.ts';

const contracts = createContractValidator();

/** Runs mirror records through the real ingestion context and maps them to Observations. */
export const observe = async (records: readonly OcppFrameRecordV1[]): Promise<Observation[]> => {
  const store = new InMemoryIngestionStore();
  const ingest = ingestFrames({
    uow: store,
    tokens: { hash: (raw) => `h_${fnv1a64(raw)}`, pseudonym: simulatedPseudonym },
    observer: silentObserver,
    policy: DEFAULT_INGESTION_POLICY,
  });
  await createFramesBatchHandler({ ingest, contracts })(
    records.map((r) => ({ key: r.chargerId, value: JSON.stringify(r) })),
  );
  return store.outbox.map(toChargerEventV1).flatMap((e) => {
    const o = toObservation(e);
    return o ? [o] : [];
  });
};

export const fold = (chargerId: string, observations: readonly Observation[]) => {
  let state: StationActivity = emptyStationActivity(chargerId as ChargerId);
  const events: NumberedEvent[] = [];
  for (const o of observations) {
    const r = applyObservation(state, o, DEFAULT_POLICIES);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
};

export const decided = (events: readonly NumberedEvent[]) =>
  events.flatMap((e) => (e.type === 'AttemptSucceeded' || e.type === 'AttemptFailed' ? [e.attempt] : []));

export const countsOf = (events: readonly NumberedEvent[]) =>
  decided(events).reduce(countOutcome, emptyCounts);

/** Plays behaviours on one connector with quiet gaps between drivers. */
export const playBehaviors = async (
  chargerId: string,
  version: SimVersion,
  behaviors: readonly Behavior[],
  gapMinutes = 20,
) => {
  const sim = offlineCharger({ chargerId, version, start: '2026-01-05T06:00:00.000Z' });
  const c = sim.charger;
  const ctx: BehaviorContext = { meterWh: 0, n: 0 };
  await c.connect();
  await c.boot();
  await c.status(1, 'Available');
  for (const b of behaviors) {
    await idle(c, 1, ctx, gapMinutes);
    await perform(c, 1, b, ctx);
  }
  await idle(c, 1, ctx, gapMinutes);
  return sim.recorder.records;
};

/** Mirror records → `charger-events.v1` messages, through the real ingestion context. */
export const chargerEventMessages = async (records: readonly OcppFrameRecordV1[]) => {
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
