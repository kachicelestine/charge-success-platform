/**
 * TypeScript mirror of the JSON Schemas. test/conformance.test.ts proves the two agree:
 * values generated from these types validate against the schemas.
 */

// ── ocpp.frames.v1 ────────────────────────────────────────────────────────────
type FrameCommon = { v: 1; chargerId: string; connectionId: string; seq: number; at: string };
export type FrameDirection = 'ChargerToCsms' | 'CsmsToCharger';
export type OcppFrameRecordV1 =
  | (FrameCommon & { kind: 'Frame'; direction: FrameDirection; raw: string })
  | (FrameCommon & { kind: 'ConnectionOpened'; protocol: string; remoteAddress?: string })
  | (FrameCommon & {
      kind: 'ConnectionClosed';
      code: number;
      reason: string;
      initiator: 'Charger' | 'Csms' | 'Gateway';
    })
  | (FrameCommon & { kind: 'MirrorGap'; fromSeq: number; toSeq: number; reason: string });

// ── charger-events.v1 ─────────────────────────────────────────────────────────
export type Availability = 'Available' | 'Occupied' | 'Reserved' | 'Unavailable' | 'Faulted';
export type ChargingPhase = 'Preparing' | 'Charging' | 'SuspendedEV' | 'SuspendedEVSE' | 'Finishing';
export type ChargingState = 'Charging' | 'EVConnected' | 'SuspendedEV' | 'SuspendedEVSE' | 'Idle';

export type ChargerEventDataV1 = {
  ChargerConnected: { protocol: string };
  ChargerDisconnected: { code: number; reason: string };
  ChargerBooted: { vendor: string; model: string; firmwareVersion: string | null; reason: string | null };
  HeartbeatObserved: Record<string, never>;
  ConnectorStatusReported: {
    evseId: number;
    connectorId: number;
    availability: Availability;
    phase: ChargingPhase | null;
    errorCode: string | null;
    vendorErrorCode: string | null;
    info: string | null;
  };
  AuthorizationResolved: {
    evseId: number | null;
    tokenHash: string;
    accepted: boolean;
    status: string;
    via: 'Authorize' | 'StartTransaction' | 'TransactionEvent';
  };
  RemoteStartRequested: { evseId: number | null; tokenHash: string; accepted: boolean };
  RemoteCommandIssued: {
    command: 'Reset' | 'UnlockConnector' | 'ChangeAvailability' | 'RemoteStop';
    evseId: number | null;
    accepted: boolean;
    status: string;
  };
  TransactionStarted: {
    transactionRef: string;
    evseId: number;
    connectorId: number;
    meterStartWh: number | null;
    tokenHash: string | null;
  };
  ChargingStateChanged: { transactionRef: string; evseId: number | null; state: ChargingState };
  MeterSampled: {
    evseId: number;
    connectorId: number | null;
    transactionRef: string | null;
    energyWh: number | null;
    powerW: number | null;
    voltageV: number | null;
    socPercent: number | null;
  };
  TransactionEnded: {
    transactionRef: string;
    evseId: number | null;
    meterStopWh: number | null;
    stopReason: string | null;
  };
  DeviceEventReported: {
    evseId: number | null;
    component: string;
    variable: string;
    actualValue: string;
    techCode: string | null;
    cleared: boolean;
  };
  OcppCallFailed: { action: string; direction: FrameDirection; errorCode: string };
  OcppCallTimedOut: { action: string; direction: FrameDirection };
  SequenceGapDetected: { transactionRef: string; expectedSeqNo: number; receivedSeqNo: number };
  MirrorGapDetected: { connectionId: string; fromSeq: number; toSeq: number };
};
export type ChargerEventType = keyof ChargerEventDataV1;

export type ChargerEventEnvelopeV1 = {
  id: string;
  chargerId: string;
  seq: number;
  occurredAt: string;
  receivedAt: string;
  ocppVersion: '1.6' | '2.0.1' | '2.1';
  offline: boolean;
  source: { connectionId: string; frameSeq: number; messageId: string | null; action: string | null };
};
export type ChargerEventV1 = {
  [K in ChargerEventType]: ChargerEventEnvelopeV1 & { type: K; data: ChargerEventDataV1[K] };
}[ChargerEventType];

// ── attempts.v1 ───────────────────────────────────────────────────────────────
export type AttemptSnapshotV1 = {
  attemptId: string;
  chargerId: string;
  evseId: number;
  connectorId: number;
  startedAt: string;
  trigger: 'PlugIn' | 'Authorize' | 'RemoteStart' | 'TransactionStart';
  first: boolean;
  policyVersion: string;
  tokenHash: string | null;
  sessionId: string | null;
  status: 'Open' | 'Succeeded' | 'Failed';
  decidedAt: string | null;
  failureReason: string | null;
  energyWh: number;
  chargingDurationMs: number;
  evidence: { chargerEventSeqs: number[] };
};
export type AttemptEventV1 = {
  id: string;
  chargerId: string;
  seq: number;
  occurredAt: string;
  type: 'AttemptStarted' | 'AttemptSucceeded' | 'AttemptFailed';
  attempt: AttemptSnapshotV1;
};

// ── sessions.v1 ───────────────────────────────────────────────────────────────
export type SessionSnapshotV1 = {
  sessionId: string;
  chargerId: string;
  evseId: number;
  connectorId: number;
  transactionRef: string;
  attemptIds: string[];
  startedAt: string;
  endedAt: string | null;
  energyWh: number;
  endReason: string | null;
};
export type SessionEventV1 = {
  id: string;
  chargerId: string;
  seq: number;
  occurredAt: string;
  type: 'SessionStarted' | 'SessionEnded';
  session: SessionSnapshotV1;
};

export type TopicPayloads = {
  'ocpp.frames.v1': OcppFrameRecordV1;
  'charger-events.v1': ChargerEventV1;
  'attempts.v1': AttemptEventV1;
  'sessions.v1': SessionEventV1;
};
