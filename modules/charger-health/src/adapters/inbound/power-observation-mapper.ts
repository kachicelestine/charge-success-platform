import type { ChargerEventV1 } from '@csp/event-contracts';
import { Instant } from '@csp/shared-kernel';
import type { PowerObservation } from '../../domain/station-power.ts';

/** `charger-events.v1` → StationPower's own view. Null when the event time can't be read. */
export const toPowerObservation = (e: ChargerEventV1): PowerObservation | null => {
  const at = Instant.parse(e.occurredAt);
  if (!at.ok) return null;
  const base = { seq: e.seq, at: at.value };
  switch (e.type) {
    case 'TransactionStarted':
      return {
        ...base,
        kind: 'TransactionStarted',
        transactionRef: e.data.transactionRef,
        evseId: e.data.evseId,
      };
    case 'MeterSampled':
      return {
        ...base,
        kind: 'Sampled',
        transactionRef: e.data.transactionRef,
        evseId: e.data.evseId,
        offeredW: e.data.powerOfferedW ?? null,
        drawnW: e.data.powerW,
      };
    case 'TransactionEnded':
      return {
        ...base,
        kind: 'TransactionEnded',
        transactionRef: e.data.transactionRef,
        evseId: e.data.evseId,
      };
    default:
      return { ...base, kind: 'TimeAdvanced' };
  }
};
