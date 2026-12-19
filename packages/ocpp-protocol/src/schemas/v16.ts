import { arr, dateTime, EMPTY, enumOf, int, obj, type Schema, str } from './builders.ts';

const idTagInfo = obj(
  { status: enumOf('Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx') },
  { expiryDate: dateTime, parentIdTag: str(20) },
);
const sampledValue = obj(
  { value: str() },
  {
    context: str(),
    format: enumOf('Raw', 'SignedData'),
    measurand: str(),
    phase: str(),
    location: str(),
    unit: str(),
  },
);
const meterValue = obj({ timestamp: dateTime, sampledValue: arr(sampledValue, 1) });
const acceptedRejected = obj({ status: enumOf('Accepted', 'Rejected') });

export const V16_SCHEMAS: Record<string, { readonly request: Schema; readonly response: Schema }> = {
  BootNotification: {
    request: obj(
      { chargePointVendor: str(20), chargePointModel: str(20) },
      {
        chargePointSerialNumber: str(25),
        chargeBoxSerialNumber: str(25),
        firmwareVersion: str(50),
        meterType: str(25),
      },
    ),
    response: obj({
      status: enumOf('Accepted', 'Pending', 'Rejected'),
      currentTime: dateTime,
      interval: int(0),
    }),
  },
  Heartbeat: { request: EMPTY, response: obj({ currentTime: dateTime }) },
  StatusNotification: {
    request: obj(
      {
        connectorId: int(0),
        errorCode: enumOf(
          'ConnectorLockFailure',
          'EVCommunicationError',
          'GroundFailure',
          'HighTemperature',
          'InternalError',
          'LocalListConflict',
          'NoError',
          'OtherError',
          'OverCurrentFailure',
          'OverVoltage',
          'PowerMeterFailure',
          'PowerSwitchFailure',
          'ReaderFailure',
          'ResetFailure',
          'UnderVoltage',
          'WeakSignal',
        ),
        status: enumOf(
          'Available',
          'Preparing',
          'Charging',
          'SuspendedEVSE',
          'SuspendedEV',
          'Finishing',
          'Reserved',
          'Unavailable',
          'Faulted',
        ),
      },
      { info: str(50), timestamp: dateTime, vendorId: str(255), vendorErrorCode: str(50) },
    ),
    response: EMPTY,
  },
  Authorize: { request: obj({ idTag: str(20) }), response: obj({ idTagInfo }) },
  StartTransaction: {
    request: obj(
      { connectorId: int(1), idTag: str(20), meterStart: int(), timestamp: dateTime },
      { reservationId: int() },
    ),
    response: obj({ idTagInfo, transactionId: int() }),
  },
  StopTransaction: {
    request: obj(
      { transactionId: int(), meterStop: int(), timestamp: dateTime },
      {
        idTag: str(20),
        reason: enumOf(
          'EmergencyStop',
          'EVDisconnected',
          'HardReset',
          'Local',
          'Other',
          'PowerLoss',
          'Reboot',
          'Remote',
          'SoftReset',
          'UnlockCommand',
          'DeAuthorized',
        ),
        transactionData: arr(meterValue),
      },
    ),
    response: obj({}, { idTagInfo }),
  },
  MeterValues: {
    request: obj({ connectorId: int(0), meterValue: arr(meterValue, 1) }, { transactionId: int() }),
    response: EMPTY,
  },
  RemoteStartTransaction: {
    request: obj({ idTag: str(20) }, { connectorId: int(1) }),
    response: acceptedRejected,
  },
  RemoteStopTransaction: { request: obj({ transactionId: int() }), response: acceptedRejected },
  Reset: { request: obj({ type: enumOf('Hard', 'Soft') }), response: acceptedRejected },
  UnlockConnector: {
    request: obj({ connectorId: int(1) }),
    response: obj({ status: enumOf('Unlocked', 'UnlockFailed', 'NotSupported') }),
  },
  ChangeAvailability: {
    request: obj({ connectorId: int(0), type: enumOf('Inoperative', 'Operative') }),
    response: obj({ status: enumOf('Accepted', 'Rejected', 'Scheduled') }),
  },
};
