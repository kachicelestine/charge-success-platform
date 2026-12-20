import { Duration } from '@csp/shared-kernel';

/**
 * SuccessPolicy — the single authority on whether an attempt succeeded (docs/specs/metric-ftcsr.md).
 * Versioned: every attempt records the version that decided it, so a policy change never
 * silently rewrites history.
 *
 * v1: an attempt succeeds when, within `decisionWindowMs` of its start, the vehicle received at
 * least `minEnergyWh` AND energy flowed for at least `minChargingMs`. Prior art: a 2022 Bay Area
 * reliability study counted a charger as working if it delivered charge for more than 2 minutes.
 */
export type SuccessPolicy = {
  readonly version: string;
  readonly minEnergyWh: number;
  readonly minChargingMs: number;
  readonly decisionWindowMs: number;
};

export const SUCCESS_POLICY_V1: SuccessPolicy = {
  version: 'success-policy/v1',
  minEnergyWh: 200,
  minChargingMs: Duration.minutes(2),
  decisionWindowMs: Duration.minutes(15),
};

/**
 * FirstAttemptPolicy — which attempts count in the FTCSR denominator.
 * v1: an attempt is a *retry* (not first) if a failed attempt on the same station was decided
 * within `retryWindowMs` before it started. Station-wide, because drivers who fail often move
 * to the next connector. Known bias: a different driver arriving within the window right after a
 * failure is counted as a retry (documented in the metric spec).
 */
export type FirstAttemptPolicy = { readonly version: string; readonly retryWindowMs: number };
export const FIRST_ATTEMPT_POLICY_V1: FirstAttemptPolicy = {
  version: 'first-attempt/v1',
  retryWindowMs: Duration.minutes(10),
};

/** Housekeeping windows for the aggregate. */
export type ActivityPolicy = {
  /** A card tap (or app start) binds to the connector plugged in within this window. */
  readonly bindWindowMs: number;
  /** An active session with no news for this long is closed as timed out. */
  readonly sessionTimeoutMs: number;
  /** Decided attempts remembered per station for the first-attempt policy. */
  readonly historySize: number;
  readonly maxEvidence: number;
};
export const ACTIVITY_POLICY_V1: ActivityPolicy = {
  bindWindowMs: Duration.minutes(3),
  sessionTimeoutMs: Duration.hours(24),
  historySize: 16,
  maxEvidence: 64,
};

export type ChargingPolicies = {
  readonly success: SuccessPolicy;
  readonly firstAttempt: FirstAttemptPolicy;
  readonly activity: ActivityPolicy;
};
export const DEFAULT_POLICIES: ChargingPolicies = {
  success: SUCCESS_POLICY_V1,
  firstAttempt: FIRST_ATTEMPT_POLICY_V1,
  activity: ACTIVITY_POLICY_V1,
};
