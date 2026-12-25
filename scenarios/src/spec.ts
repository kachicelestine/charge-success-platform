import type { Behavior } from '@csp/testing';
import type { PaymentsSpec } from './payments-spec.ts';

/**
 * A fleet scenario. Everything is derived from `seed`, so a scenario is reproducible on any
 * machine: same seed, same frames, same metrics. All data is simulated.
 */
export type ScenarioSpec = {
  readonly name: string;
  readonly description: string;
  readonly seed: number;
  readonly chargers: number;
  readonly evsesPerCharger: number;
  /** Share of chargers speaking OCPP 2.0.1; the rest speak 1.6J. */
  readonly share201: number;
  readonly start: string;
  readonly days: number;
  /** Drivers per charger per day: uniform in [min, max]. */
  readonly driversPerDay: readonly [number, number];
  /** Relative weights of driver behaviours (one behaviour = one driver intent). */
  readonly behaviors: Readonly<Partial<Record<Behavior, number>>>;
  /** Probability that a charger has a reported outage in a given week, and its length in hours. */
  readonly outage: { readonly weeklyProbability: number; readonly hours: readonly [number, number] };
  /**
   * Power-limited sites (`site-battery.ts`). Absent: every charger offers its rating, and the fleet
   * plays exactly as it did before this field existed.
   */
  readonly power?: {
    /** Share of chargers that run off an on-site battery behind a small grid connection. */
    readonly batteryShare: number;
    /** Probability, per charger and day, of a queue: drivers arriving back to back. */
    readonly queueDailyProbability: number;
    /** How many drivers a queue holds: uniform in [min, max]. */
    readonly queueDrivers: readonly [number, number];
  };
  /**
   * Card payments through a simulated provider (`payments.ts`), some settled wrong on purpose.
   * Absent: no payment facts, and the fleet plays exactly as it did before this field existed.
   */
  readonly payments?: PaymentsSpec;
};
