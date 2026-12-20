import type { Instant } from '@csp/shared-kernel';

/** This context's view of a charger. Mapped from `charger-events.v1` by the inbound adapter. */
type Base = { readonly seq: number; readonly at: Instant };
export type ReportedAvailability = 'Available' | 'Occupied' | 'Reserved' | 'Unavailable' | 'Faulted';

export type HealthObservation =
  | (Base & {
      readonly kind: 'StatusReported';
      readonly evseId: number;
      readonly availability: ReportedAvailability;
    })
  | (Base & { readonly kind: 'Connected' })
  | (Base & { readonly kind: 'Disconnected' })
  | (Base & { readonly kind: 'TimeAdvanced' });
