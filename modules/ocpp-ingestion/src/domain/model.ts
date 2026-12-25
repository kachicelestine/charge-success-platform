import type { ChargerId, Instant } from '@csp/shared-kernel';

/** OCPP versions as this context's model knows them. 2.1 is read with the 2.0.1 translator. */
export type OcppVersion = '1.6' | '2.0.1' | '2.1';
export type Direction = 'ChargerToCsms' | 'CsmsToCharger';

/** An OCPP-J RPC frame, already split by the protocol library at the edge. */
export type RpcFrame =
  | {
      readonly type: 'CALL' | 'SEND';
      readonly messageId: string;
      readonly action: string;
      readonly payload: unknown;
    }
  | { readonly type: 'CALLRESULT'; readonly messageId: string; readonly payload: unknown }
  | {
      readonly type: 'CALLERROR' | 'CALLRESULTERROR';
      readonly messageId: string;
      readonly errorCode: string;
      readonly errorDescription: string;
      readonly errorDetails: unknown;
    }
  | { readonly type: 'Malformed'; readonly reason: string };

type RecordBase = { readonly connectionId: string; readonly seq: number; readonly receivedAt: Instant };

/** One mirrored record from the gateway, in this context's terms. */
export type InboundRecord =
  | (RecordBase & { readonly kind: 'Frame'; readonly direction: Direction; readonly frame: RpcFrame })
  | (RecordBase & {
      readonly kind: 'ConnectionOpened';
      readonly protocol: OcppVersion | null;
      readonly subprotocol: string;
    })
  | (RecordBase & { readonly kind: 'ConnectionClosed'; readonly code: number; readonly reason: string })
  | (RecordBase & { readonly kind: 'MirrorGap'; readonly fromSeq: number; readonly toSeq: number });

export type Availability = 'Available' | 'Occupied' | 'Reserved' | 'Unavailable' | 'Faulted';
export type ChargingPhase = 'Preparing' | 'Charging' | 'SuspendedEV' | 'SuspendedEVSE' | 'Finishing';
export type ChargingState = 'Charging' | 'EVConnected' | 'SuspendedEV' | 'SuspendedEVSE' | 'Idle';
export type RemoteCommand = 'Reset' | 'UnlockConnector' | 'ChangeAvailability' | 'RemoteStop';

export type VehicleAdministration = 'Universal' | 'Local' | 'Unknown';

/** What a vehicle ID (an Autocharge MAC address) says about the car, and no more (ADR 0013). */
export type VehicleSignature = {
  readonly idType: 'MacAddress';
  /** Universal: the prefix names the vendor. Local: set by software, often random. Unknown: not an address. */
  readonly administration: VehicleAdministration;
  /** The 24-bit vendor prefix (OUI) as `AA-BB-CC`, only when the address is universally administered. */
  readonly prefix: string | null;
};

/** The canonical, version-neutral facts this context publishes (Published Language `charger-events.v1`). */
export type ChargerEventData = {
  ChargerConnected: { readonly protocol: string };
  ChargerDisconnected: { readonly code: number; readonly reason: string };
  ChargerBooted: {
    readonly vendor: string;
    readonly model: string;
    readonly firmwareVersion: string | null;
    readonly reason: string | null;
  };
  HeartbeatObserved: Record<string, never>;
  ConnectorStatusReported: {
    readonly evseId: number;
    readonly connectorId: number;
    readonly availability: Availability;
    readonly phase: ChargingPhase | null;
    readonly errorCode: string | null;
    readonly vendorErrorCode: string | null;
    readonly info: string | null;
  };
  AuthorizationResolved: {
    readonly evseId: number | null;
    readonly tokenHash: string;
    readonly accepted: boolean;
    readonly status: string;
    readonly via: 'Authorize' | 'StartTransaction' | 'TransactionEvent';
    /** Present when the token was a vehicle ID: its signature, never the address. */
    readonly vehicle?: VehicleSignature;
  };
  RemoteStartRequested: {
    readonly evseId: number | null;
    readonly tokenHash: string;
    readonly accepted: boolean;
  };
  RemoteCommandIssued: {
    readonly command: RemoteCommand;
    readonly evseId: number | null;
    readonly accepted: boolean;
    readonly status: string;
  };
  TransactionStarted: {
    readonly transactionRef: string;
    readonly evseId: number;
    readonly connectorId: number;
    readonly meterStartWh: number | null;
    readonly tokenHash: string | null;
  };
  ChargingStateChanged: {
    readonly transactionRef: string;
    readonly evseId: number | null;
    readonly state: ChargingState;
  };
  MeterSampled: {
    readonly evseId: number;
    readonly connectorId: number | null;
    readonly transactionRef: string | null;
    readonly energyWh: number | null;
    readonly powerW: number | null;
    readonly powerOfferedW: number | null;
    readonly voltageV: number | null;
    readonly socPercent: number | null;
  };
  TransactionEnded: {
    readonly transactionRef: string;
    readonly evseId: number | null;
    readonly meterStopWh: number | null;
    readonly stopReason: string | null;
  };
  DeviceEventReported: {
    readonly evseId: number | null;
    readonly component: string;
    readonly variable: string;
    readonly actualValue: string;
    readonly techCode: string | null;
    readonly cleared: boolean;
  };
  OcppCallFailed: { readonly action: string; readonly direction: Direction; readonly errorCode: string };
  OcppCallTimedOut: { readonly action: string; readonly direction: Direction };
  SequenceGapDetected: {
    readonly transactionRef: string;
    readonly expectedSeqNo: number;
    readonly receivedSeqNo: number;
  };
  MirrorGapDetected: { readonly connectionId: string; readonly fromSeq: number; readonly toSeq: number };
};
export type ChargerEventType = keyof ChargerEventData;

export type ChargerEventSource = {
  readonly connectionId: string;
  readonly frameSeq: number;
  readonly messageId: string | null;
  readonly action: string | null;
};

export type ChargerEvent = {
  [K in ChargerEventType]: {
    readonly id: string;
    readonly chargerId: ChargerId;
    /** Gap-free, monotonic per charger. Downstream contexts deduplicate with a high-water mark on it. */
    readonly seq: number;
    readonly type: K;
    readonly occurredAt: Instant;
    readonly receivedAt: Instant;
    readonly ocppVersion: OcppVersion;
    readonly offline: boolean;
    readonly source: ChargerEventSource;
    readonly data: ChargerEventData[K];
  };
}[ChargerEventType];

/** A translated fact before the aggregate gives it an identity and a sequence number. */
export type EventDraft = {
  [K in ChargerEventType]: {
    readonly type: K;
    readonly data: ChargerEventData[K];
    readonly occurredAt: Instant;
    readonly offline?: boolean;
  };
}[ChargerEventType];
