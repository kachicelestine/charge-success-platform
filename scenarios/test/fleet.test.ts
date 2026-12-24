import { describe, expect, it } from 'vitest';
import { POWER_LIMITED, planFleet, playOffline, type ScenarioSpec } from '../src/index.ts';

describe('playCharger: queues and reported outages share one clock', () => {
  it('a queue that runs into an outage never swallows it, and no driver starts while the station is faulted', async () => {
    // An outage on day 0 and day 7 at every charger, and a queue every day, so queues cross outages.
    const spec: ScenarioSpec = {
      ...POWER_LIMITED,
      chargers: 10,
      days: 8,
      outage: { weeklyProbability: 1, hours: [2, 4] as const },
      power: { batteryShare: 0.5, queueDailyProbability: 1, queueDrivers: [3, 7] },
    };
    const { pipeline, manifest } = await playOffline(spec);
    const statuses = pipeline.stores.ingestion.outbox.filter(
      (e) => e.type === 'ConnectorStatusReported' && e.data.evseId === 0,
    );
    for (const { chargerId } of planFleet(spec)) {
      const mine = statuses.filter((e) => e.chargerId === chargerId);
      const faults = mine.filter(
        (e) => e.type === 'ConnectorStatusReported' && e.data.availability === 'Faulted',
      );
      expect({ chargerId, outages: faults.length }).toEqual({ chargerId, outages: 2 });
      for (const f of faults) {
        const back = mine.find(
          (e) =>
            e.occurredAt > f.occurredAt &&
            e.type === 'ConnectorStatusReported' &&
            e.data.availability === 'Available',
        );
        expect(back).toBeDefined();
        const during = manifest.filter(
          (m) =>
            m.chargerId === chargerId &&
            Date.parse(m.from) >= f.occurredAt &&
            Date.parse(m.from) < (back?.occurredAt ?? Number.POSITIVE_INFINITY),
        );
        expect(during).toEqual([]);
      }
    }
  }, 180_000);
});
