/** OCPP 1.6J message shapes for the subset this platform interprets. Field names follow the spec. */

export type V16ChargePointErrorCode =
  | 'ConnectorLockFailure'
  | 'EVCommunicationError'
  | 'GroundFailure'
  | 'HighTemperature'
  | 'InternalError'
  | 'LocalListConflict'
  | 'NoError'
  | 'OtherError'
  | 'OverCurrentFailure'
  | 'OverVoltage'
  | 'PowerMeterFailure'
  | 'PowerSwitchFailure'
  | 'ReaderFailure'
  | 'ResetFailure'
  | 'UnderVoltage'
  | 'WeakSignal';

export type V16ChargePointStatus =
  | 'Available'
  | 'Preparing'
  | 'Charging'
  | 'SuspendedEVSE'
  | 'SuspendedEV'
  | 'Finishing'
  | 'Reserved'
  | 'Unavailable'
  | 'Faulted';

export type V16AuthorizationStatus = 'Accepted' | 'Blocked' | 'Expired' | 'Invalid' | 'ConcurrentTx';
export type V16IdTagInfo = {
  readonly status: V16AuthorizationStatus;
  readonly expiryDate?: string;
  readonly parentIdTag?: string;
};

export type V16StopReason =
  | 'EmergencyStop'
  | 'EVDisconnected'
  | 'HardReset'
  | 'Local'
  | 'Other'
  | 'PowerLoss'
  | 'Reboot'
  | 'Remote'
  | 'SoftReset'
  | 'UnlockCommand'
  | 'DeAuthorized';

export type V16SampledValue = {
  readonly value: string;
  readonly context?: string;
  readonly format?: 'Raw' | 'SignedData';
  readonly measurand?: string;
  readonly phase?: string;
  readonly location?: string;
  readonly unit?: string;
};
export type V16MeterValue = { readonly timestamp: string; readonly sampledValue: readonly V16SampledValue[] };

export type V16BootNotificationReq = {
  readonly chargePointVendor: string;
  readonly chargePointModel: string;
  readonly chargePointSerialNumber?: string;
  readonly firmwareVersion?: string;
};
export type V16BootNotificationConf = {
  readonly status: 'Accepted' | 'Pending' | 'Rejected';
  readonly currentTime: string;
  readonly interval: number;
};
export type V16StatusNotificationReq = {
  readonly connectorId: number;
  readonly errorCode: V16ChargePointErrorCode;
  readonly status: V16ChargePointStatus;
  readonly info?: string;
  readonly timestamp?: string;
  readonly vendorId?: string;
  readonly vendorErrorCode?: string;
};
export type V16AuthorizeReq = { readonly idTag: string };
export type V16AuthorizeConf = { readonly idTagInfo: V16IdTagInfo };
export type V16StartTransactionReq = {
  readonly connectorId: number;
  readonly idTag: string;
  readonly meterStart: number;
  readonly timestamp: string;
  readonly reservationId?: number;
};
export type V16StartTransactionConf = { readonly idTagInfo: V16IdTagInfo; readonly transactionId: number };
export type V16StopTransactionReq = {
  readonly transactionId: number;
  readonly meterStop: number;
  readonly timestamp: string;
  readonly idTag?: string;
  readonly reason?: V16StopReason;
  readonly transactionData?: readonly V16MeterValue[];
};
export type V16MeterValuesReq = {
  readonly connectorId: number;
  readonly transactionId?: number;
  readonly meterValue: readonly V16MeterValue[];
};
export type V16RemoteStartTransactionReq = { readonly idTag: string; readonly connectorId?: number };
export type V16RemoteStopTransactionReq = { readonly transactionId: number };
export type V16AcceptedRejected = { readonly status: 'Accepted' | 'Rejected' };
