import type { Instant } from '@csp/shared-kernel';

/**
 * What this context needs to know about a charger, in its own language. The inbound adapter
 * maps `charger-events.v1` into these; nothing from OCPP or the integration contract leaks in.
 * `seq` is the charger's gap-free event sequence, used as an idempotency high-water mark.
 */
type Base = { readonly seq: number; readonly at: Instant };

export type Availability = 'Available' | 'Occupied' | 'Reserved' | 'Unavailable' | 'Faulted';

export type Observation =
  | (Base & {
      readonly kind: 'StatusReported';
      readonly evseId: number;
      readonly connectorId: number;
      readonly availability: Availability;
      /** OCPP 1.6 detail: 'Charging' marks energy transfer; null on 2.0.1. */
      readonly charging: boolean;
      readonly faultCode: string | null;
    })
  | (Base & {
      readonly kind: 'AuthorizationResolved' | 'RemoteStartRequested';
      readonly evseId: number | null;
      readonly tokenHash: string;
      readonly accepted: boolean;
    })
  | (Base & {
      readonly kind: 'TransactionStarted';
      readonly transactionRef: string;
      readonly evseId: number;
      readonly connectorId: number;
      readonly meterStartWh: number | null;
      readonly tokenHash: string | null;
    })
  | (Base & {
      readonly kind: 'MeterSampled';
      readonly evseId: number;
      readonly transactionRef: string | null;
      readonly energyWh: number | null;
      readonly powerW: number | null;
    })
  | (Base & {
      readonly kind: 'ChargingStateChanged';
      readonly transactionRef: string;
      readonly charging: boolean;
    })
  | (Base & {
      readonly kind: 'TransactionEnded';
      readonly transactionRef: string;
      readonly meterStopWh: number | null;
      readonly stopReason: string | null;
    })
  | (Base & { readonly kind: 'AuthorizationUnanswered'; readonly failed: boolean })
  | (Base & { readonly kind: 'StationRebooted' })
  | (Base & { readonly kind: 'TimeAdvanced' });
