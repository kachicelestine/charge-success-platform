import { readMeterValue } from './meter.ts';
import type { Availability, ChargingPhase, Direction, RemoteCommand, RpcFrame } from './model.ts';
import { int, list, num, obj, str } from './read.ts';
import { vehicleOf } from './vehicle-id.ts';
import {
  dropTx,
  emit,
  eventTime,
  findTx,
  NO_CONTEXT,
  opposite,
  remember,
  takePending,
  txRef,
  upsertTx,
  vehicleField,
  type Work,
} from './work.ts';

/** OCPP 1.6 ChargePointStatus → canonical availability (+ the finer 1.6 phase, kept as detail). */
const STATUS: Readonly<Record<string, { availability: Availability; phase: ChargingPhase | null }>> = {
  Available: { availability: 'Available', phase: null },
  Preparing: { availability: 'Occupied', phase: 'Preparing' },
  Charging: { availability: 'Occupied', phase: 'Charging' },
  SuspendedEV: { availability: 'Occupied', phase: 'SuspendedEV' },
  SuspendedEVSE: { availability: 'Occupied', phase: 'SuspendedEVSE' },
  Finishing: { availability: 'Occupied', phase: 'Finishing' },
  Reserved: { availability: 'Reserved', phase: null },
  Unavailable: { availability: 'Unavailable', phase: null },
  Faulted: { availability: 'Faulted', phase: null },
};

const COMMANDS: Readonly<Record<string, RemoteCommand>> = {
  Reset: 'Reset',
  UnlockConnector: 'UnlockConnector',
  ChangeAvailability: 'ChangeAvailability',
  RemoteStopTransaction: 'RemoteStop',
};

/**
 * 1.6 has one connector per "connectorId"; the 2.0.1 hierarchy maps it to EVSE n, connector 1.
 * connectorId 0 means the whole charge point.
 */
const evseOf = (connectorId: number): { evseId: number; connectorId: number } => ({
  evseId: connectorId,
  connectorId: connectorId === 0 ? 0 : 1,
});

export const translateV16 = (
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
  const pend = (ctx: Partial<typeof NO_CONTEXT>, at = eventTime(w, null)) =>
    remember(w, {
      key: `ChargerToCsms|${id}`,
      direction: 'ChargerToCsms',
      messageId: id,
      action: frame.action,
      at,
      ctx: { ...NO_CONTEXT, ...ctx },
    });

  switch (frame.action) {
    case 'BootNotification':
      emit(
        w,
        {
          type: 'ChargerBooted',
          data: {
            vendor: str(p, 'chargePointVendor') ?? 'unknown',
            model: str(p, 'chargePointModel') ?? 'unknown',
            firmwareVersion: str(p, 'firmwareVersion'),
            reason: null,
          },
          occurredAt: eventTime(w, null),
        },
        id,
        frame.action,
      );
      return;
    case 'Heartbeat':
      emit(w, { type: 'HeartbeatObserved', data: {}, occurredAt: eventTime(w, null) }, id, frame.action);
      return;
    case 'StatusNotification': {
      const status = STATUS[str(p, 'status') ?? ''];
      const connectorId = int(p, 'connectorId');
      if (!status || connectorId === null) return;
      const errorCode = str(p, 'errorCode');
      emit(
        w,
        {
          type: 'ConnectorStatusReported',
          data: {
            ...evseOf(connectorId),
            availability: status.availability,
            phase: status.phase,
            errorCode: errorCode === 'NoError' ? null : errorCode,
            vendorErrorCode: str(p, 'vendorErrorCode'),
            info: str(p, 'info'),
          },
          occurredAt: eventTime(w, str(p, 'timestamp')),
        },
        id,
        frame.action,
      );
      return;
    }
    case 'Authorize': {
      const idTag = str(p, 'idTag');
      if (idTag !== null) pend({ tokenHash: w.deps.hashToken(idTag), vehicle: vehicleOf(idTag) });
      return;
    }
    case 'StartTransaction': {
      const idTag = str(p, 'idTag');
      const connectorId = int(p, 'connectorId');
      if (connectorId === null) return;
      const { evseId, connectorId: conn } = evseOf(connectorId);
      pend(
        {
          tokenHash: idTag === null ? null : w.deps.hashToken(idTag),
          vehicle: idTag === null ? null : vehicleOf(idTag),
          evseId,
          connectorId: conn,
          meterStartWh: num(p, 'meterStart'),
        },
        eventTime(w, str(p, 'timestamp')),
      );
      return;
    }
    case 'StopTransaction': {
      const ocppTxId = int(p, 'transactionId');
      if (ocppTxId === null) return;
      const tx = findTx(w, String(ocppTxId));
      emit(
        w,
        {
          type: 'TransactionEnded',
          data: {
            transactionRef: tx?.ref ?? txRef(w, String(ocppTxId)),
            evseId: tx?.evseId ?? null,
            meterStopWh: num(p, 'meterStop'),
            stopReason: str(p, 'reason') ?? 'Local',
          },
          occurredAt: eventTime(w, str(p, 'timestamp')),
        },
        id,
        frame.action,
      );
      dropTx(w, String(ocppTxId));
      return;
    }
    case 'MeterValues': {
      const connectorId = int(p, 'connectorId');
      if (connectorId === null) return;
      const ocppTxId = int(p, 'transactionId');
      const tx = ocppTxId === null ? null : findTx(w, String(ocppTxId));
      const { evseId, connectorId: conn } = evseOf(connectorId);
      for (const mv of list(p, 'meterValue')) {
        const r = readMeterValue(mv);
        emit(
          w,
          {
            type: 'MeterSampled',
            data: {
              evseId,
              connectorId: connectorId === 0 ? null : conn,
              transactionRef: ocppTxId === null ? null : (tx?.ref ?? txRef(w, String(ocppTxId))),
              energyWh: r.energyWh,
              powerW: r.powerW,
              powerOfferedW: r.powerOfferedW,
              voltageV: r.voltageV,
              socPercent: r.socPercent,
            },
            occurredAt: eventTime(w, r.timestamp),
          },
          id,
          frame.action,
        );
      }
      return;
    }
    default:
      return; // DataTransfer, FirmwareStatusNotification, …: mirrored and stored, not interpreted.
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
  if (frame.action === 'RemoteStartTransaction') {
    const idTag = str(p, 'idTag');
    if (idTag === null) return;
    const connectorId = int(p, 'connectorId');
    remember(w, {
      ...base,
      ctx: {
        ...NO_CONTEXT,
        tokenHash: w.deps.hashToken(idTag),
        evseId: connectorId === null ? null : connectorId,
      },
    });
    return;
  }
  const command = COMMANDS[frame.action];
  if (command) {
    const connectorId = int(p, 'connectorId');
    const ocppTxId = int(p, 'transactionId');
    const tx = ocppTxId === null ? null : findTx(w, String(ocppTxId));
    remember(w, { ...base, ctx: { ...NO_CONTEXT, command, evseId: connectorId ?? tx?.evseId ?? null } });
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
    case 'Authorize': {
      const status = str(obj(p, 'idTagInfo'), 'status') ?? 'Invalid';
      if (call.ctx.tokenHash === null) return;
      emit(
        w,
        {
          type: 'AuthorizationResolved',
          data: {
            evseId: null,
            tokenHash: call.ctx.tokenHash,
            accepted: status === 'Accepted',
            status,
            via: 'Authorize',
            ...vehicleField(call.ctx),
          },
          occurredAt: at,
        },
        messageId,
        call.action,
      );
      return;
    }
    case 'StartTransaction': {
      const ocppTxId = int(p, 'transactionId');
      const status = str(obj(p, 'idTagInfo'), 'status') ?? 'Invalid';
      const evseId = call.ctx.evseId ?? 0;
      const connectorId = call.ctx.connectorId ?? 1;
      if (call.ctx.tokenHash !== null) {
        emit(
          w,
          {
            type: 'AuthorizationResolved',
            data: {
              evseId,
              tokenHash: call.ctx.tokenHash,
              accepted: status === 'Accepted',
              status,
              via: 'StartTransaction',
              ...vehicleField(call.ctx),
            },
            occurredAt: at,
          },
          messageId,
          call.action,
        );
      }
      if (ocppTxId === null) return;
      const ref = txRef(w, String(ocppTxId));
      upsertTx(w, {
        ocppTxId: String(ocppTxId),
        ref,
        evseId,
        connectorId,
        lastSeqNo: null,
        chargingState: null,
        tokenHash: call.ctx.tokenHash,
      });
      emit(
        w,
        {
          type: 'TransactionStarted',
          data: {
            transactionRef: ref,
            evseId,
            connectorId,
            meterStartWh: call.ctx.meterStartWh,
            tokenHash: call.ctx.tokenHash,
          },
          occurredAt: at,
        },
        messageId,
        call.action,
      );
      return;
    }
    case 'RemoteStartTransaction': {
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
