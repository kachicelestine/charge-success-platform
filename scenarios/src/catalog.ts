import type { ScenarioSpec } from './spec.ts';

/**
 * "Your chargers report 99% uptime. Your drivers see 7x%." — the M1 demo. Failure shares are
 * illustrative, shaped after public reliability reporting (e.g. ChargerHelp 2025); they are not data from
 * any operator.
 */
export const BASELINE: ScenarioSpec = {
  name: 'baseline',
  description: 'Reported uptime above 99% while roughly one in four first attempts fails.',
  seed: 42,
  chargers: 40,
  evsesPerCharger: 2,
  share201: 0.5,
  start: '2026-03-02T00:00:00.000Z',
  days: 14,
  driversPerDay: [4, 9],
  behaviors: {
    success: 64,
    tapFirstSuccess: 8,
    authRejected: 6,
    tapRejectedThenPlug: 3,
    authTimeout: 4,
    plugAndLeave: 3,
    connectorFault: 3,
    earlyStop: 4,
    noEnergy: 3,
    retryAfterRejection: 2,
  },
  outage: { weeklyProbability: 0.3, hours: [2, 6] },
};

/** A small version of the baseline for fast tests and the live laptop demo. */
export const SMOKE: ScenarioSpec = { ...BASELINE, name: 'smoke', chargers: 6, days: 2 };

export const SCENARIOS: Readonly<Record<string, ScenarioSpec>> = { baseline: BASELINE, smoke: SMOKE };
