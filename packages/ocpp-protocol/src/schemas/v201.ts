import { arr, bool, dateTime, EMPTY, enumOf, int, num, obj, type Schema, str } from './builders.ts';

const idToken = obj({ idToken: str(36), type: str() });
const authorizationStatus = enumOf(
  'Accepted',
  'Blocked',
  'ConcurrentTx',
  'Expired',
  'Invalid',
  'NoCredit',
  'NotAllowedTypeEVSE',
  'NotAtThisLocation',
  'NotAtThisTime',
  'Unknown',
);
const idTokenInfo = obj({ status: authorizationStatus });
const evse = obj({ id: int(0) }, { connectorId: int(0) });
const sampledValue = obj(
  { value: num },
  {
    context: str(),
    measurand: str(),
    phase: str(),
    location: str(),
    unitOfMeasure: obj({}, { unit: str(20), multiplier: int() }),
  },
);
const meterValue = obj({ timestamp: dateTime, sampledValue: arr(sampledValue, 1) });
const acceptedRejected = obj({ status: enumOf('Accepted', 'Rejected') });

export const V201_SCHEMAS: Record<string, { readonly request: Schema; readonly response: Schema }> = {
  BootNotification: {
    request: obj({
      chargingStation: obj(
        { model: str(20), vendorName: str(50) },
        { serialNumber: str(25), firmwareVersion: str(50) },
      ),
      reason: str(),
    }),
    response: obj({
      currentTime: dateTime,
      interval: int(0),
      status: enumOf('Accepted', 'Pending', 'Rejected'),
    }),
  },
  Heartbeat: { request: EMPTY, response: obj({ currentTime: dateTime }) },
  StatusNotification: {
    request: obj({
      timestamp: dateTime,
      connectorStatus: enumOf('Available', 'Occupied', 'Reserved', 'Unavailable', 'Faulted'),
      evseId: int(0),
      connectorId: int(0),
    }),
    response: EMPTY,
  },
  Authorize: { request: obj({ idToken }), response: obj({ idTokenInfo }) },
  TransactionEvent: {
    request: obj(
      {
        eventType: enumOf('Started', 'Updated', 'Ended'),
        timestamp: dateTime,
        triggerReason: str(),
        seqNo: int(0),
        transactionInfo: obj(
          { transactionId: str(36) },
          {
            chargingState: enumOf('Charging', 'EVConnected', 'SuspendedEV', 'SuspendedEVSE', 'Idle'),
            stoppedReason: str(),
            remoteStartId: int(),
          },
        ),
      },
      { offline: bool, idToken, evse, meterValue: arr(meterValue, 1) },
    ),
    response: obj({}, { idTokenInfo }),
  },
  MeterValues: { request: obj({ evseId: int(0), meterValue: arr(meterValue, 1) }), response: EMPTY },
  NotifyEvent: {
    request: obj(
      {
        generatedAt: dateTime,
        seqNo: int(0),
        eventData: arr(
          obj(
            {
              eventId: int(),
              timestamp: dateTime,
              trigger: enumOf('Alerting', 'Delta', 'Periodic'),
              actualValue: str(2500),
              eventNotificationType: str(),
              component: obj({ name: str(50) }, { instance: str(50), evse }),
              variable: obj({ name: str(50) }, { instance: str(50) }),
            },
            { techCode: str(50), techInfo: str(500), cleared: bool },
          ),
          1,
        ),
      },
      { tbc: bool },
    ),
    response: EMPTY,
  },
  RequestStartTransaction: {
    request: obj({ remoteStartId: int(), idToken }, { evseId: int(1) }),
    response: obj({ status: enumOf('Accepted', 'Rejected') }, { transactionId: str(36) }),
  },
  RequestStopTransaction: { request: obj({ transactionId: str(36) }), response: acceptedRejected },
  Reset: {
    request: obj({ type: enumOf('Immediate', 'OnIdle') }, { evseId: int() }),
    response: obj({ status: str() }),
  },
  UnlockConnector: { request: obj({ evseId: int(), connectorId: int() }), response: obj({ status: str() }) },
  ChangeAvailability: {
    request: obj({ operationalStatus: enumOf('Inoperative', 'Operative') }, { evse }),
    response: obj({ status: str() }),
  },
};
