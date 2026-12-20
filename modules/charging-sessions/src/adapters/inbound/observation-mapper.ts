import type { ChargerEventV1 } from '@csp/event-contracts';
import { Instant } from '@csp/shared-kernel';
import type { Observation } from '../../domain/observation.ts';

/**
 * Translates the Published Language (`charger-events.v1`) into this context's Observation.
 * Every event maps to something, at least `TimeAdvanced`, so the idempotency high-water mark
 * and the event-time watermark see the whole stream. Unknown future event types are tolerated.
 */
export const toObservation = (e: ChargerEventV1): Observation | null => {
  const at = Instant.parse(e.occurredAt);
  if (!at.ok) return null;
  const base = { seq: e.seq, at: at.value };
  switch (e.type) {
    case 'ConnectorStatusReported':
      return {
        ...base,
        kind: 'StatusReported',
        evseId: e.data.evseId,
        connectorId: e.data.connectorId,
        availability: e.data.availability,
        charging: e.data.phase === 'Charging',
        faultCode: e.data.vendorErrorCode ?? e.data.errorCode,
      };
    case 'AuthorizationResolved':
    case 'RemoteStartRequested':
      return {
        ...base,
        kind: e.type,
        evseId: e.data.evseId,
        tokenHash: e.data.tokenHash,
        accepted: e.data.accepted,
      };
    case 'TransactionStarted':
      return {
        ...base,
        kind: 'TransactionStarted',
        transactionRef: e.data.transactionRef,
        evseId: e.data.evseId,
        connectorId: e.data.connectorId,
        meterStartWh: e.data.meterStartWh,
        tokenHash: e.data.tokenHash,
      };
    case 'MeterSampled':
      return {
        ...base,
        kind: 'MeterSampled',
        evseId: e.data.evseId,
        transactionRef: e.data.transactionRef,
        energyWh: e.data.energyWh,
        powerW: e.data.powerW,
      };
    case 'ChargingStateChanged':
      return {
        ...base,
        kind: 'ChargingStateChanged',
        transactionRef: e.data.transactionRef,
        charging: e.data.state === 'Charging',
      };
    case 'TransactionEnded':
      return {
        ...base,
        kind: 'TransactionEnded',
        transactionRef: e.data.transactionRef,
        meterStopWh: e.data.meterStopWh,
        stopReason: e.data.stopReason,
      };
    case 'OcppCallTimedOut':
      return e.data.action === 'Authorize'
        ? { ...base, kind: 'AuthorizationUnanswered', failed: false }
        : { ...base, kind: 'TimeAdvanced' };
    case 'OcppCallFailed':
      return e.data.action === 'Authorize'
        ? { ...base, kind: 'AuthorizationUnanswered', failed: true }
        : { ...base, kind: 'TimeAdvanced' };
    case 'ChargerBooted':
      return { ...base, kind: 'StationRebooted' };
    default:
      return { ...base, kind: 'TimeAdvanced' };
  }
};
