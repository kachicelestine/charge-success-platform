/**
 * The versioned payment-assurance policy (spec §7). Every finding records the version that decided
 * it. Changing a value means a new version and a new revision of the spec.
 */
export type PaymentPolicy = {
  readonly version: string;
  /** How long after the driver stopped charging the operator has to capture or release. */
  readonly settleWithinMs: number;
  /** How long an unmatched hold waits for its attempt before it is checked on its own. */
  readonly orphanAfterMs: number;
  /** How far a hold's anchor may be from its attempt's start (token), or its activity (EVSE). */
  readonly matchWindowMs: number;
  /** An attempt that delivered no more than this delivered nothing. */
  readonly noEnergyWh: number;
  /** Facts, holds, attempts and sessions this far behind the station's clock are pruned. */
  readonly retentionMs: number;
  /** An `Open` finding older than this leaves the aggregate (its last snapshot stays readable). */
  readonly maxRetentionMs: number;
  /** A station quiet this long (real time) is ticked this far past its last event. */
  readonly quietForMs: number;
};

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

export const PAYMENT_POLICY_V1: PaymentPolicy = {
  version: 'payment-assurance/v1',
  settleWithinMs: 15 * MIN,
  orphanAfterMs: 60 * MIN,
  matchWindowMs: 10 * MIN,
  noEnergyWh: 0,
  retentionMs: 7 * DAY,
  maxRetentionMs: 30 * DAY,
  quietForMs: 20 * MIN,
};
