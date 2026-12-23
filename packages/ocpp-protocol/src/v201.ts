/** OCPP 2.0.1 message shapes for the subset this platform interprets. Field names follow the spec. */

export type V201ConnectorStatus = 'Available' | 'Occupied' | 'Reserved' | 'Unavailable' | 'Faulted';
export type V201IdToken = { readonly idToken: string; readonly type: string };
export type V201AuthorizationStatus =
  | 'Accepted'
  | 'Blocked'
  | 'ConcurrentTx'
  | 'Expired'
  | 'Invalid'
  | 'NoCredit'
  | 'NotAllowedTypeEVSE'
  | 'NotAtThisLocation'
  | 'NotAtThisTime'
  | 'Unknown';
export type V201IdTokenInfo = { readonly status: V201AuthorizationStatus };
export type V201ChargingState = 'Charging' | 'EVConnected' | 'SuspendedEV' | 'SuspendedEVSE' | 'Idle';
export type V201Reason =
  | 'DeAuthorized'
  | 'EmergencyStop'
  | 'EnergyLimitReached'
  | 'EVDisconnected'
  | 'GroundFault'
  | 'ImmediateReset'
  | 'Local'
  | 'LocalOutOfCredit'
  | 'MasterPass'
  | 'Other'
  | 'OvercurrentFault'
  | 'PowerLoss'
  | 'PowerQuality'
  | 'Reboot'
  | 'Remote'
  | 'SOCLimitReached'
  | 'StoppedByEV'
  | 'TimeLimitReached'
  | 'Timeout';
/** TriggerReasonEnumType: why the station sent a TransactionEvent. */
export type V201TriggerReason =
  | 'Authorized'
  | 'CablePluggedIn'
  | 'ChargingRateChanged'
  | 'ChargingStateChanged'
  | 'Deauthorized'
  | 'EnergyLimitReached'
  | 'EVCommunicationLost'
  | 'EVConnectTimeout'
  | 'MeterValueClock'
  | 'MeterValuePeriodic'
  | 'TimeLimitReached'
  | 'Trigger'
  | 'UnlockCommand'
  | 'StopAuthorized'
  | 'EVDeparted'
  | 'EVDetected'
  | 'RemoteStop'
  | 'RemoteStart'
  | 'AbnormalCondition'
  | 'SignedDataReceived'
  | 'ResetCommand';
/** BootReasonEnumType: why the station sent a BootNotification. */
export type V201BootReason =
  | 'ApplicationReset'
  | 'FirmwareUpdate'
  | 'LocalReset'
  | 'PowerUp'
  | 'RemoteReset'
  | 'ScheduledReset'
  | 'Triggered'
  | 'Unknown'
  | 'Watchdog';

export type V201SampledValue = {
  readonly value: number;
  readonly context?: string;
  readonly measurand?: string;
  readonly phase?: string;
  readonly location?: string;
  readonly unitOfMeasure?: { readonly unit?: string; readonly multiplier?: number };
};
export type V201MeterValue = {
  readonly timestamp: string;
  readonly sampledValue: readonly V201SampledValue[];
};
export type V201Evse = { readonly id: number; readonly connectorId?: number };

export type V201BootNotificationRequest = {
  readonly chargingStation: {
    readonly model: string;
    readonly vendorName: string;
    readonly serialNumber?: string;
    readonly firmwareVersion?: string;
  };
  readonly reason: string;
};
export type V201StatusNotificationRequest = {
  readonly timestamp: string;
  readonly connectorStatus: V201ConnectorStatus;
  readonly evseId: number;
  readonly connectorId: number;
};
export type V201AuthorizeRequest = { readonly idToken: V201IdToken };
export type V201AuthorizeResponse = { readonly idTokenInfo: V201IdTokenInfo };
export type V201TransactionEventRequest = {
  readonly eventType: 'Started' | 'Updated' | 'Ended';
  readonly timestamp: string;
  readonly triggerReason: string;
  readonly seqNo: number;
  readonly offline?: boolean;
  readonly transactionInfo: {
    readonly transactionId: string;
    readonly chargingState?: V201ChargingState;
    readonly stoppedReason?: V201Reason;
    readonly remoteStartId?: number;
  };
  readonly idToken?: V201IdToken;
  readonly evse?: V201Evse;
  readonly meterValue?: readonly V201MeterValue[];
};
export type V201TransactionEventResponse = { readonly idTokenInfo?: V201IdTokenInfo };
export type V201MeterValuesRequest = {
  readonly evseId: number;
  readonly meterValue: readonly V201MeterValue[];
};
export type V201EventData = {
  readonly eventId: number;
  readonly timestamp: string;
  readonly trigger: 'Alerting' | 'Delta' | 'Periodic';
  readonly actualValue: string;
  readonly techCode?: string;
  readonly techInfo?: string;
  readonly cleared?: boolean;
  readonly eventNotificationType: string;
  readonly component: { readonly name: string; readonly instance?: string; readonly evse?: V201Evse };
  readonly variable: { readonly name: string; readonly instance?: string };
};
export type V201NotifyEventRequest = {
  readonly generatedAt: string;
  readonly seqNo: number;
  readonly tbc?: boolean;
  readonly eventData: readonly V201EventData[];
};
export type V201RequestStartTransactionRequest = {
  readonly evseId?: number;
  readonly remoteStartId: number;
  readonly idToken: V201IdToken;
};
export type V201RequestStopTransactionRequest = { readonly transactionId: string };
export type V201AcceptedRejected = { readonly status: 'Accepted' | 'Rejected' };
