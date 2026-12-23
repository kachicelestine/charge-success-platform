import {
  applyStatusObservations,
  createStatusObservationsBatchHandler,
  InMemoryStatusTimeStore,
  STATUS_TIME_POLICY_V1,
  statusTimeQueries,
} from '@csp/charger-health';
import { createContractValidator } from '@csp/event-contracts';
import type { Instant } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { StatusTimeSource } from '../../src/application/ports/status-time-source.ts';
import { complianceQueries } from '../../src/application/queries/compliance-reports.ts';

const MIN = 60_000;
const T = Date.parse('2026-12-21T10:00:00.000Z');
const at = (min: number) => new Date(T + min * MIN).toISOString();

/** status-observations.v1 records of one feed, numbered in order: the published language, as consumed. */
const records = (feedId: string, facts: readonly (readonly [number, Record<string, unknown>])[]) =>
  facts.map(([min, fact], i) => ({
    key: feedId,
    value: JSON.stringify({ id: `${feedId}:${i + 1}`, feedId, seq: i + 1, polledAt: at(min), ...fact }),
  }));
const seen = (evseKey: string, status: string) => ({
  type: 'EvseStatusObserved',
  evseKey,
  status: { kind: 'Ocpi', status },
  reportedAt: null,
});
const described = (evseKey: string, maxPowerKw: number) => ({
  type: 'EvseDescribed',
  evseKey,
  maxPowerKw,
  accessHours: { kind: 'Always' },
});
const polled = {
  type: 'FeedPolled',
  outcome: 'Complete',
  failure: null,
  durationMs: 5,
  evses: 2,
  changed: 0,
  rejected: 0,
  retryAfterMs: null,
};

describe('compliance reports over charger-health status time', () => {
  it('applies both packs to status time built from status-observations.v1', async () => {
    const store = new InMemoryStatusTimeStore();
    const handle = createStatusObservationsBatchHandler({
      apply: applyStatusObservations({ uow: store, policy: STATUS_TIME_POLICY_V1 }),
      contracts: createContractValidator(),
    });
    const summary = await handle(
      records('uk-7', [
        [0, seen('A', 'Available')],
        [0, described('A', 150)],
        [0, seen('B', 'Unknown')],
        [0, described('B', 22)],
        [0, polled],
        [10, seen('A', 'OutOfOrder')],
        [10, polled],
        [20, polled],
      ]),
    );
    expect(summary).toMatchObject({ invalid: 0, applied: 8 });

    // charger-health's query is the source as it is: no adapter in between.
    const source: StatusTimeSource = statusTimeQueries(store);
    const q = complianceQueries({ source });
    const hour = { from: T as Instant, to: (T + 60 * MIN) as Instant };

    const uk = await q.ukReliability('uk-7', hour);
    // A (150 kW): Available 10:00–10:10, out of order 10:10–10:20, settled to 10:20. B is 22 kW.
    expect(uk).toMatchObject({
      feedId: 'uk-7',
      gaps: 0,
      settledUntil: at(20),
      evses: { rapid: 1, powerUnknown: 0 },
      timeMs: { working: 10 * MIN, notWorking: 10 * MIN, ineligible: 0, unobserved: 0 },
      law: 0.5,
      guidance: 0.5,
      coverage: 1,
    });

    const afir = await q.afirData('uk-7', hour);
    expect(afir).toMatchObject({
      evses: 2,
      timeMs: { complete: 20 * MIN, unknown: 20 * MIN, unobserved: 0 },
      completeness: 0.5,
      freshness: 'NotMeasurable',
    });

    expect(await q.ukReliability('nope', hour)).toBeNull();
    expect(await q.afirData('nope', hour)).toBeNull();
  });
});
