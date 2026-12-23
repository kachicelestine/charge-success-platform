import type { Instant } from '@csp/shared-kernel';

/**
 * Status time as charger-health publishes it, taken as it is (Conformist): compliance never asks the
 * upstream context to change for a report. These types mirror charger-health's public query result
 * structurally, so its intervals can be passed in without translation.
 */
export type OcpiStatus =
  | 'Available'
  | 'Blocked'
  | 'Charging'
  | 'Inoperative'
  | 'OutOfOrder'
  | 'Planned'
  | 'Removed'
  | 'Reserved'
  | 'Unknown';

export type PublishedStatus =
  | { readonly kind: 'Ocpi'; readonly status: OcpiStatus }
  | { readonly kind: 'Unrecognised'; readonly raw: string };

/** Opening hours as the feed publishes them, in the site's local time (OCPI: Monday = 1 … Sunday = 7). */
export type AccessHours =
  | { readonly kind: 'Always' }
  | {
      readonly kind: 'Weekly';
      readonly periods: readonly { readonly weekday: number; readonly begin: string; readonly end: string }[];
    }
  | { readonly kind: 'NotPublished' };

export type EvseDescription = { readonly maxPowerKw: number | null; readonly accessHours: AccessHours };

/** A half-open time range, [from, to). */
export type TimeWindow = { readonly from: Instant; readonly to: Instant };

/** One EVSE's time in one published status, or unobserved (`status: null`). */
export type StatusInterval = {
  readonly evseKey: string;
  readonly from: Instant;
  readonly to: Instant;
  readonly status: PublishedStatus | null;
  readonly description: EvseDescription | null;
};
