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

/**
 * What a vehicle ID says about the car (ADR 0013). `prefix` is the 24-bit vendor prefix as
 * `AA-BB-CC`, only when the address is universally administered; the address itself is never sent.
 */
export type VehicleSignatureV1 = {
  idType: 'MacAddress';
  administration: 'Universal' | 'Local' | 'Unknown';
  prefix: string | null;
};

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
    /** Present when the token was a vehicle ID (ADR 0013). */
    vehicle?: VehicleSignatureV1;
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
    /** Optional: added after v1 shipped. Null or absent when the charger sent no Power.Offered. */
    powerOfferedW?: number | null;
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

// ── status-observations.v1 ────────────────────────────────────────────────────
export type OcpiEvseStatusV1 =
  | 'Available'
  | 'Blocked'
  | 'Charging'
  | 'Inoperative'
  | 'OutOfOrder'
  | 'Planned'
  | 'Removed'
  | 'Reserved'
  | 'Unknown';
/** An OCPI status, or a value outside OCPI kept raw. Tolerant readers treat an unknown `kind` as unknown. */
export type PublishedStatusV1 =
  { kind: 'Ocpi'; status: OcpiEvseStatusV1 } | { kind: 'Unrecognised'; raw: string };
export type AccessHoursV1 =
  | { kind: 'Always' }
  | { kind: 'Weekly'; periods: { weekday: number; begin: string; end: string }[] }
  | { kind: 'NotPublished' };
export type DataQualityIssueV1 = {
  kind:
    | 'NonStandardStatus'
    | 'NonStandardEnvelope'
    | 'MissingTimestamp'
    | 'UnparseableTimestamp'
    | 'TimestampInFuture'
    | 'TimestampWentBackwards'
    | 'StatusChangedWithoutNewTimestamp'
    | 'DuplicateEvse'
    | 'MalformedRecord';
  raw?: string;
  detail?: string;
  reportedAt?: string;
  previous?: string;
  from?: PublishedStatusV1;
  to?: PublishedStatusV1;
  ref?: string;
  reason?: string;
};
type StatusObservationEnvelopeV1 = { id: string; feedId: string; seq: number; polledAt: string };
export type StatusObservationV1 = StatusObservationEnvelopeV1 &
  (
    | {
        type: 'EvseStatusObserved';
        evseKey: string;
        status: PublishedStatusV1;
        previous?: PublishedStatusV1;
        reportedAt: string | null;
      }
    | { type: 'EvseDescribed'; evseKey: string; maxPowerKw: number | null; accessHours: AccessHoursV1 }
    | { type: 'EvseVanished'; evseKey: string; lastStatus: PublishedStatusV1 }
    | { type: 'DataQualityIssueFound'; evseKey: string | null; issue: DataQualityIssueV1 }
    | {
        type: 'FeedPolled';
        outcome: 'Complete' | 'Partial' | 'Failed';
        failure: string | null;
        durationMs: number;
        evses: number;
        changed: number;
        rejected: number;
        retryAfterMs: number | null;
        freshness?: { medianAgeMinutes: number | null; olderThanADay: number; withoutTimestamp: number };
      }
  );

// ── failures.v1 ───────────────────────────────────────────────────────────────
export type FaultDomainV1 = 'Vehicle' | 'Charger' | 'Power' | 'Service' | 'Unknown';
/** Extensible: consumers treat an action they don't know as `WatchForRepeats`. */
export type NextActionV1 =
  | 'CheckAuthorization'
  | 'CheckSiteSupply'
  | 'RemoteReset'
  | 'RemoteResetThenTechnician'
  | 'ReviewOperatorCommand'
  | 'NoChargerAction'
  | 'WatchForRepeats';
export type FailureSnapshotV1 = {
  attemptId: string;
  chargerId: string;
  evseId: number;
  failureReason: string;
  startedAt: string;
  decidedAt: string;
  domain: FaultDomainV1;
  /** Set exactly when domain is Unknown. */
  unknownReason: string | null;
  confidence: 'direct' | 'pattern' | 'none';
  /** A ChargeX MREC code, or null with the reason none applies. */
  mrec: { code: string | null; unmappedReason: string | null };
  rule: string;
  nextAction: NextActionV1;
  policyVersion: string;
  /** 1 for the first classification, then one more per reclassification. */
  revision: number;
  evidence: { chargerEventSeqs: number[] };
};
export type FailureEventV1 =
  | {
      id: string;
      chargerId: string;
      seq: number;
      occurredAt: string;
      type: 'FailureClassified';
      failure: FailureSnapshotV1;
    }
  | {
      id: string;
      chargerId: string;
      seq: number;
      occurredAt: string;
      type: 'FailureReclassified';
      failure: FailureSnapshotV1;
      previous: { domain: FaultDomainV1; rule: string; revision: number };
    };

// ── signals.v1 ────────────────────────────────────────────────────────────────
/** Extensible: consumers treat a verdict they don't know as `Unknown`. */
export type SupplyVerdictV1 = 'Full' | 'Limited' | 'Depleting' | 'Exhausted' | 'Unknown';
export type SessionPowerV1 = {
  transactionRef: string;
  evseId: number | null;
  /** When charger-health first saw the transaction; null if it saw only the end. */
  startedAt: string | null;
  endedAt: string;
  supply: SupplyVerdictV1;
  lowestOfferedW: number | null;
  meanOfferedW: number | null;
  meanDrawnW: number | null;
  /** The most this station has offered, in W. */
  referenceW: number | null;
  /** Back-to-back sessions so far, this one included; 0 when it joined no chain. */
  chain: number;
  evidence: { chargerEventSeqs: number[] };
  /** The charger-event seq of the transaction's end, which decided this summary. */
  sourceSeq: number;
  policyVersion: string;
};
export type SignalEventV1 = {
  id: string;
  chargerId: string;
  seq: number;
  occurredAt: string;
  type: 'SessionPowerSummarised';
  session: SessionPowerV1;
};

// ── payment-events.v1 ─────────────────────────────────────────────────────────
/** Extensible: a consumer reads a source it doesn't know like any other. */
export type PaymentSourceV1 = 'simulated' | 'provider-webhook' | 'ocpp-settlement';
type PaymentEnvelopeV1 = {
  /** The provider's event ID: the deduplication key. */
  id: string;
  chargerId: string;
  occurredAt: string;
  source: PaymentSourceV1;
  paymentRef: string;
  /** Minor units (cents, pence). */
  amountMinor: number;
  /** ISO 4217. */
  currency: string;
};
export type PaymentEventV1 =
  | (PaymentEnvelopeV1 & { type: 'HoldPlaced'; evseId: number | null; tokenHash: string | null })
  | (PaymentEnvelopeV1 & { type: 'HoldIncreased' })
  | (PaymentEnvelopeV1 & { type: 'Captured' })
  | (PaymentEnvelopeV1 & { type: 'HoldReleased' })
  | (PaymentEnvelopeV1 & { type: 'Refunded' });

// ── payment-findings.v1 ───────────────────────────────────────────────────────
/** Extensible: a consumer shows a kind it doesn't know by its name. */
export type PaymentFindingKindV1 =
  'DoubleHold' | 'ChargedForFailedAttempt' | 'CaptureExceedsHold' | 'StaleHold';
export type PaymentFindingStatusV1 = 'Open' | 'Resolved' | 'Withdrawn';
export type PaymentFindingV1 = {
  /** `${chargerId}/${paymentRef}`: one finding per hold at most. A charger ID never holds a `/`. */
  findingId: string;
  chargerId: string;
  paymentRef: string;
  kind: PaymentFindingKindV1;
  status: PaymentFindingStatusV1;
  currency: string;
  hold: {
    authorisedMinor: number;
    capturedMinor: number;
    releasedMinor: number;
    refundedMinor: number;
    openMinor: number;
  };
  /** What the operator should do now; both zero once the money is back. */
  recommendation: { refundMinor: number; releaseMinor: number };
  attempt: {
    attemptId: string | null;
    matchedBy: 'token' | 'evse-time' | 'none';
    status: string | null;
    failureReason: string | null;
    energyWh: number | null;
    evseId: number | null;
    decidedAt: string | null;
  };
  placedAt: string;
  deadline: string;
  policyVersion: string;
  /** 1 for the first answer, then one more per revision. */
  revision: number;
  evidence: { paymentEventIds: string[]; chargerEventSeqs: number[] };
};
export type PaymentFindingEventV1 =
  | {
      id: string;
      chargerId: string;
      seq: number;
      occurredAt: string;
      type: 'PaymentFindingRaised';
      finding: PaymentFindingV1;
    }
  | {
      id: string;
      chargerId: string;
      seq: number;
      occurredAt: string;
      type: 'PaymentFindingRevised';
      finding: PaymentFindingV1;
      previous: { kind: PaymentFindingKindV1; status: PaymentFindingStatusV1; revision: number };
    };

export type TopicPayloads = {
  'ocpp.frames.v1': OcppFrameRecordV1;
  'charger-events.v1': ChargerEventV1;
  'attempts.v1': AttemptEventV1;
  'sessions.v1': SessionEventV1;
  'status-observations.v1': StatusObservationV1;
  'failures.v1': FailureEventV1;
  'signals.v1': SignalEventV1;
  'payment-events.v1': PaymentEventV1;
  'payment-findings.v1': PaymentFindingEventV1;
};
