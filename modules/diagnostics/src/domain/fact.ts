import type { Instant } from '@csp/shared-kernel';

/**
 * What diagnostics needs to know about a charger, in its own language. The inbound adapter maps
 * `charger-events.v1` into these; nothing from OCPP or the integration contract leaks in.
 * `seq` is the charger's gap-free event sequence: the idempotency high-water mark, and the
 * reference an evidence bundle carries. An `evseId` of null or 0 means the whole station.
 */
type Base = { readonly seq: number; readonly at: Instant };

/** Who is holding energy back while the car is plugged in: the car, or the charger. */
export type Suspension = 'SuspendedEV' | 'SuspendedEVSE';

export type Fact =
  | (Base & {
      readonly kind: 'StatusReported';
      readonly evseId: number;
      readonly availability: 'Available' | 'Occupied' | 'Reserved' | 'Unavailable' | 'Faulted';
      /** OCPP 1.6 detail of an occupied connector; null on 2.0.1. */
      readonly suspension: Suspension | null;
      /** The charger's error code, null for none (1.6 `NoError`). */
      readonly errorCode: string | null;
      readonly vendorErrorCode: string | null;
    })
  | (Base & {
      /** A device-model problem the charger raised (2.0.1 NotifyEvent), not one that cleared. */
      readonly kind: 'FaultRaised';
      readonly evseId: number | null;
      readonly code: string;
      readonly techCode: string | null;
    })
  | (Base & { readonly kind: 'Booted'; readonly reason: string | null })
  | (Base & { readonly kind: 'TransactionStarted'; readonly transactionRef: string; readonly evseId: number })
  | (Base & {
      readonly kind: 'ChargingStateChanged';
      readonly transactionRef: string;
      readonly evseId: number | null;
      readonly suspension: Suspension | null;
    })
  | (Base & {
      readonly kind: 'TransactionEnded';
      readonly transactionRef: string;
      readonly evseId: number | null;
      readonly stopReason: string | null;
    })
  | (Base & {
      /** An operator command the charger accepted (reset, unlock, availability, remote stop). */
      readonly kind: 'OperatorCommand';
      readonly command: 'Reset' | 'UnlockConnector' | 'ChangeAvailability' | 'RemoteStop';
      readonly evseId: number | null;
    })
  /** Anything else: it only moves the seq high-water mark and the event-time watermark. */
  | (Base & { readonly kind: 'TimeAdvanced' });

/** Facts worth keeping as evidence; `TimeAdvanced` never is. */
export type EvidenceFact = Exclude<Fact, { readonly kind: 'TimeAdvanced' }>;

export const isEvidence = (f: Fact): f is EvidenceFact => f.kind !== 'TimeAdvanced';

/** The EVSE a fact is about, null for the whole station. */
export const evseOf = (f: EvidenceFact): number | null => {
  switch (f.kind) {
    case 'Booted':
      return null;
    default:
      return f.evseId === null || f.evseId === 0 ? null : f.evseId;
  }
};
