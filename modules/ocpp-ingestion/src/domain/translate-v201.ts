import { readMeterValue } from './meter.ts';
import type { Availability, ChargingState, Direction, RemoteCommand, RpcFrame } from './model.ts';
import { bool, int, list, obj, str } from './read.ts';
import { vehicleOf } from './vehicle-id.ts';
import {
  dropTx,
  emit,
  eventTime,
  findTx,
  NO_CONTEXT,
  opposite,
  remember,
  type TxContext,
  takePending,
  txRef,
  upsertTx,
  vehicleField,
  type Work,
} from './work.ts';

const AVAILABILITY: ReadonlySet<string> = new Set([
  'Available',
  'Occupied',
  'Reserved',
  'Unavailable',
  'Faulted',
]);
const CHARGING_STATES: ReadonlySet<string> = new Set([
  'Charging',
  'EVConnected',
  'SuspendedEV',
  'SuspendedEVSE',
  'Idle',
]);
const COMMANDS: Readonly<Record<string, RemoteCommand>> = {
  Reset: 'Reset',
  UnlockConnector: 'UnlockConnector',
  ChangeAvailability: 'ChangeAvailability',
  RequestStopTransaction: 'RemoteStop',
};

/** OCPP 2.0.1 (and 2.1, which is a superset for every message read here). */
export const translateV201 = (
  w: Work,
  direction: Direction,
  frame: Exclude<RpcFrame, { type: 'Malformed' }>,
): void => {
  switch (frame.type) {
    case 'CALL':
    case 'SEND':
      if (direction === 'ChargerToCsms') chargerCall(w, frame);
      else csmsCall(w, frame);
      return;
    case 'CALLRESULT':
      result(w, direction, frame.messageId, frame.payload);
      return;
    case 'CALLERROR':
    case 'CALLRESULTERROR': {
      const call = takePending(w, `${opposite(direction)}|${frame.messageId}`);
      if (!call) return;
      emit(
        w,
        {
          type: 'OcppCallFailed',
          data: { action: call.action, direction: call.direction, errorCode: frame.errorCode },
          occurredAt: eventTime(w, null),
        },
        frame.messageId,
        call.action,
      );
    }
  }
};

const chargerCall = (w: Work, frame: { messageId: string; action: string; payload: unknown }): void => {
  const p = frame.payload;
  const id = frame.messageId;
  const action = frame.action;
  switch (action) {
    case 'BootNotification': {
      const station = obj(p, 'chargingStation');
      emit(
        w,
        {
          type: 'ChargerBooted',
          data: {
            vendor: str(station, 'vendorName') ?? 'unknown',
            model: str(station, 'model') ?? 'unknown',
            firmwareVersion: str(station, 'firmwareVersion'),
            reason: str(p, 'reason'),
          },
          occurredAt: eventTime(w, null),
        },
        id,
        action,
      );
      return;
    }
    case 'Heartbeat':
      emit(w, { type: 'HeartbeatObserved', data: {}, occurredAt: eventTime(w, null) }, id, action);
      return;
    case 'StatusNotification': {
      const status = str(p, 'connectorStatus');
      const evseId = int(p, 'evseId');
      const connectorId = int(p, 'connectorId');
      if (status === null || !AVAILABILITY.has(status) || evseId === null || connectorId === null) return;
      emit(
        w,
        {
          type: 'ConnectorStatusReported',
          data: {
            evseId,
            connectorId,
            availability: status as Availability,
            phase: null,
            errorCode: null,
            vendorErrorCode: null,
            info: null,
          },
          occurredAt: eventTime(w, str(p, 'timestamp')),
        },
        id,
        action,
      );
      return;
    }
    case 'Authorize': {
      const idToken = obj(p, 'idToken');
      const token = str(idToken, 'idToken');
      if (token === null) return;
      remember(w, {
        key: `ChargerToCsms|${id}`,
        direction: 'ChargerToCsms',
        messageId: id,
        action,
        at: eventTime(w, null),
        ctx: {
          ...NO_CONTEXT,
          tokenHash: w.deps.hashToken(token),
          vehicle: vehicleOf(token, str(idToken, 'type')),
        },
      });
      return;
    }
    case 'TransactionEvent':
      transactionEvent(w, id, p);
      return;
    case 'MeterValues': {
      const evseId = int(p, 'evseId');
      if (evseId === null) return;
      for (const mv of list(p, 'meterValue')) {
        const r = readMeterValue(mv);
        emit(
          w,
          {
            type: 'MeterSampled',
            data: {
              evseId,
              connectorId: null,
              transactionRef: null,
              energyWh: r.energyWh,
              powerW: r.powerW,
              powerOfferedW: r.powerOfferedW,
              voltageV: r.voltageV,
              socPercent: r.socPercent,
            },
            occurredAt: eventTime(w, r.timestamp),
          },
          id,
          action,
        );
      }
      return;
    }
    case 'NotifyEvent': {
      for (const e of list(p, 'eventData')) {
        const component = obj(e, 'component');
        const variable = obj(e, 'variable');
        const name = str(component, 'name');
        const variableName = str(variable, 'name');
        if (name === null || variableName === null) continue;
        emit(
          w,
          {
            type: 'DeviceEventReported',
            data: {
              evseId: int(obj(component, 'evse'), 'id'),
              component: name,
              variable: variableName,
              actualValue: str(e, 'actualValue') ?? '',
              techCode: str(e, 'techCode'),
              cleared: bool(e, 'cleared') ?? false,
            },
            occurredAt: eventTime(w, str(e, 'timestamp')),
          },
          id,
          action,
        );
      }
      return;
    }
    default:
      return;
  }
};

/**
 * TransactionEvent carries the whole transaction lifecycle in 2.0.1. `seqNo` increments per
 * transaction; a jump means messages were lost, which we report once and never paper over.
 */
const transactionEvent = (w: Work, id: string, p: unknown): void => {
  const action = 'TransactionEvent';
  const info = obj(p, 'transactionInfo');
  const ocppTxId = str(info, 'transactionId');
  const eventType = str(p, 'eventType');
  const seqNo = int(p, 'seqNo');
  if (ocppTxId === null || eventType === null) return;
  const offline = bool(p, 'offline') ?? false;
  const at = eventTime(w, str(p, 'timestamp'), offline);
  const ref = txRef(w, ocppTxId);
  const evse = obj(p, 'evse');
  const known = findTx(w, ocppTxId);

  if (seqNo !== null) {
    const last = known?.lastSeqNo ?? null;
    // A transaction first seen mid-stream (its Started was lost) is expected to have begun at 0.
    const expected = last === null ? (eventType === 'Started' ? seqNo : 0) : last + 1;
    if (seqNo > expected) {
      emit(
        w,
        {
          type: 'SequenceGapDetected',
          data: { transactionRef: ref, expectedSeqNo: expected, receivedSeqNo: seqNo },
          occurredAt: at,
          offline,
        },
        id,
        action,
      );
    }
  }

  const idToken = obj(p, 'idToken');
  const token = str(idToken, 'idToken');
  const tokenHash = token === null ? (known?.tokenHash ?? null) : w.deps.hashToken(token);
  let tx: TxContext = known ?? {
    ocppTxId,
    ref,
    evseId: int(evse, 'id') ?? 0,
    connectorId: int(evse, 'connectorId') ?? 1,
    lastSeqNo: null,
    chargingState: null,
    tokenHash,
  };
  tx = {
    ...tx,
    evseId: int(evse, 'id') ?? tx.evseId,
    connectorId: int(evse, 'connectorId') ?? tx.connectorId,
    lastSeqNo: seqNo === null ? tx.lastSeqNo : Math.max(seqNo, tx.lastSeqNo ?? -1),
    tokenHash,
  };

  const readings = list(p, 'meterValue').map(readMeterValue);
  if (eventType === 'Started') {
    emit(
      w,
      {
        type: 'TransactionStarted',
        data: {
          transactionRef: ref,
          evseId: tx.evseId,
          connectorId: tx.connectorId,
          meterStartWh: readings.find((r) => r.energyWh !== null)?.energyWh ?? null,
          tokenHash,
        },
        occurredAt: at,
        offline,
      },
      id,
      action,
    );
  }

  const state = str(info, 'chargingState');
  if (state !== null && CHARGING_STATES.has(state) && state !== tx.chargingState) {
    tx = { ...tx, chargingState: state as ChargingState };
    emit(
      w,
      {
        type: 'ChargingStateChanged',
        data: { transactionRef: ref, evseId: tx.evseId, state: state as ChargingState },
        occurredAt: at,
        offline,
      },
      id,
      action,
    );
  }

  for (const r of readings) {
    emit(
      w,
      {
        type: 'MeterSampled',
        data: {
          evseId: tx.evseId,
          connectorId: tx.connectorId,
          transactionRef: ref,
          energyWh: r.energyWh,
          powerW: r.powerW,
          powerOfferedW: r.powerOfferedW,
          voltageV: r.voltageV,
          socPercent: r.socPercent,
        },
        occurredAt: r.timestamp === null ? at : eventTime(w, r.timestamp, true),
        offline,
      },
      id,
      action,
    );
  }

  // The response may carry idTokenInfo; remember the call so the result can be interpreted.
  if (token !== null) {
    remember(
      w,
      {
        key: `ChargerToCsms|${id}`,
        direction: 'ChargerToCsms',
        messageId: id,
        action,
        at,
        ctx: {
          ...NO_CONTEXT,
          tokenHash,
          evseId: tx.evseId,
          vehicle: vehicleOf(token, str(idToken, 'type')),
        },
      },
      offline,
    );
  }

  if (eventType === 'Ended') {
    const last = [...readings].reverse().find((r) => r.energyWh !== null);
    emit(
      w,
      {
        type: 'TransactionEnded',
        data: {
          transactionRef: ref,
          evseId: tx.evseId,
          meterStopWh: last?.energyWh ?? null,
          stopReason: str(info, 'stoppedReason') ?? 'Local',
        },
        occurredAt: at,
        offline,
      },
      id,
      action,
    );
    dropTx(w, ocppTxId);
  } else {
    upsertTx(w, tx);
  }
};

const csmsCall = (w: Work, frame: { messageId: string; action: string; payload: unknown }): void => {
  const p = frame.payload;
  const base = {
    key: `CsmsToCharger|${frame.messageId}`,
    direction: 'CsmsToCharger' as const,
    messageId: frame.messageId,
    action: frame.action,
    at: eventTime(w, null),
  };
  if (frame.action === 'RequestStartTransaction') {
    const token = str(obj(p, 'idToken'), 'idToken');
    if (token === null) return;
    remember(w, {
      ...base,
      ctx: { ...NO_CONTEXT, tokenHash: w.deps.hashToken(token), evseId: int(p, 'evseId') },
    });
    return;
  }
  const command = COMMANDS[frame.action];
  if (command) {
    const ocppTxId = str(p, 'transactionId');
    const evseId =
      int(p, 'evseId') ??
      int(obj(p, 'evse'), 'id') ??
      (ocppTxId === null ? null : (findTx(w, ocppTxId)?.evseId ?? null));
    remember(w, { ...base, ctx: { ...NO_CONTEXT, command, evseId } });
  }
};

const result = (w: Work, direction: Direction, messageId: string, p: unknown): void => {
  const call = takePending(w, `${opposite(direction)}|${messageId}`);
  if (!call) {
    w.notes.push({ type: 'UncorrelatedResponse', messageId, direction });
    return;
  }
  const at = call.at;
  switch (call.action) {
    case 'Authorize':
    case 'TransactionEvent': {
      const status = str(obj(p, 'idTokenInfo'), 'status');
      if (status === null || call.ctx.tokenHash === null) return;
      emit(
        w,
        {
          type: 'AuthorizationResolved',
          data: {
            evseId: call.ctx.evseId,
            tokenHash: call.ctx.tokenHash,
            accepted: status === 'Accepted',
            status,
            via: call.action === 'Authorize' ? 'Authorize' : 'TransactionEvent',
            ...vehicleField(call.ctx),
          },
          occurredAt: at,
        },
        messageId,
        call.action,
      );
      return;
    }
    case 'RequestStartTransaction': {
      if (call.ctx.tokenHash === null) return;
      emit(
        w,
        {
          type: 'RemoteStartRequested',
          data: {
            evseId: call.ctx.evseId,
            tokenHash: call.ctx.tokenHash,
            accepted: str(p, 'status') === 'Accepted',
          },
          occurredAt: at,
        },
        messageId,
        call.action,
      );
      return;
    }
    default: {
      if (call.ctx.command === null) return;
      const status = str(p, 'status') ?? 'Unknown';
      emit(
        w,
        {
          type: 'RemoteCommandIssued',
          data: {
            command: call.ctx.command,
            evseId: call.ctx.evseId,
            accepted: status === 'Accepted' || status === 'Unlocked' || status === 'Scheduled',
            status,
          },
          occurredAt: at,
        },
        messageId,
        call.action,
      );
    }
  }
};
