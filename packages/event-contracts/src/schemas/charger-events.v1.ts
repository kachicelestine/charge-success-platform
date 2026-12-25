import {
  bool,
  int,
  type JsonSchema,
  lit,
  nat,
  nint,
  nnum,
  nstr,
  obj,
  oneOfStr,
  str,
  time,
  union,
} from './builders.ts';

const envelope = {
  id: str,
  chargerId: str,
  seq: nat,
  occurredAt: time,
  receivedAt: time,
  ocppVersion: oneOfStr(['1.6', '2.0.1', '2.1'], true),
  offline: bool,
  source: obj({ connectionId: str, frameSeq: nat, messageId: nstr, action: nstr }),
};

const variant = (
  type: string,
  data: Record<string, JsonSchema>,
  optional: Record<string, JsonSchema> = {},
): JsonSchema => obj({ ...envelope, type: lit(type), data: obj(data, optional) });

export const CHARGER_EVENT_TYPES = [
  'ChargerConnected',
  'ChargerDisconnected',
  'ChargerBooted',
  'HeartbeatObserved',
  'ConnectorStatusReported',
  'AuthorizationResolved',
  'RemoteStartRequested',
  'RemoteCommandIssued',
  'TransactionStarted',
  'ChargingStateChanged',
  'MeterSampled',
  'TransactionEnded',
  'DeviceEventReported',
  'OcppCallFailed',
  'OcppCallTimedOut',
  'SequenceGapDetected',
  'MirrorGapDetected',
] as const;

const direction = oneOfStr(['ChargerToCsms', 'CsmsToCharger']);

/** Topic `charger-events.v1`, key = chargerId. The canonical, OCPP-version-neutral Published Language. */
export const ChargerEventsV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/charger-events.v1.json',
  title: 'charger-events.v1',
  description:
    'Canonical charger events produced by the ocpp-ingestion anti-corruption layer. `seq` is gap-free per charger. ' +
    'Consumers must ignore unknown `type` values and unknown fields.',
  ...union([
    variant('ChargerConnected', { protocol: str }),
    variant('ChargerDisconnected', { code: int, reason: str }),
    variant('ChargerBooted', { vendor: str, model: str, firmwareVersion: nstr, reason: nstr }),
    variant('HeartbeatObserved', {}),
    variant('ConnectorStatusReported', {
      evseId: nat,
      connectorId: nat,
      availability: oneOfStr(['Available', 'Occupied', 'Reserved', 'Unavailable', 'Faulted']),
      phase: {
        type: ['string', 'null'],
        enum: ['Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Finishing', null],
      } as JsonSchema,
      errorCode: nstr,
      vendorErrorCode: nstr,
      info: nstr,
    }),
    variant(
      'AuthorizationResolved',
      {
        evseId: nint,
        tokenHash: str,
        accepted: bool,
        status: str,
        via: oneOfStr(['Authorize', 'StartTransaction', 'TransactionEvent'], true),
      },
      // Added after release (ADR 0013): present when the token was a vehicle ID (an Autocharge MAC
      // address). Its 24-bit vendor prefix only when universally administered; never the address.
      {
        vehicle: obj({
          idType: oneOfStr(['MacAddress'], true),
          administration: oneOfStr(['Universal', 'Local', 'Unknown'], true),
          prefix: nstr,
        }),
      },
    ),
    variant('RemoteStartRequested', { evseId: nint, tokenHash: str, accepted: bool }),
    variant('RemoteCommandIssued', {
      command: oneOfStr(['Reset', 'UnlockConnector', 'ChangeAvailability', 'RemoteStop'], true),
      evseId: nint,
      accepted: bool,
      status: str,
    }),
    variant('TransactionStarted', {
      transactionRef: str,
      evseId: nat,
      connectorId: nat,
      meterStartWh: nnum,
      tokenHash: nstr,
    }),
    variant('ChargingStateChanged', {
      transactionRef: str,
      evseId: nint,
      state: oneOfStr(['Charging', 'EVConnected', 'SuspendedEV', 'SuspendedEVSE', 'Idle']),
    }),
    variant(
      'MeterSampled',
      {
        evseId: nat,
        connectorId: nint,
        transactionRef: nstr,
        energyWh: nnum,
        powerW: nnum,
        voltageV: nnum,
        socPercent: nnum,
      },
      // Power.Offered, added after release: the most the charger offered, whatever the car drew.
      { powerOfferedW: nnum },
    ),
    variant('TransactionEnded', { transactionRef: str, evseId: nint, meterStopWh: nnum, stopReason: nstr }),
    variant('DeviceEventReported', {
      evseId: nint,
      component: str,
      variable: str,
      actualValue: str,
      techCode: nstr,
      cleared: bool,
    }),
    variant('OcppCallFailed', { action: str, direction, errorCode: str }),
    variant('OcppCallTimedOut', { action: str, direction }),
    variant('SequenceGapDetected', { transactionRef: str, expectedSeqNo: nat, receivedSeqNo: nat }),
    variant('MirrorGapDetected', { connectionId: str, fromSeq: nat, toSeq: nat }),
  ]),
};
