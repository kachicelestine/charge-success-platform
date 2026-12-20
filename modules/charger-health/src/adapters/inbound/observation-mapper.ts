import type { ChargerEventV1 } from '@csp/event-contracts';
import { Instant } from '@csp/shared-kernel';
import type { HealthObservation } from '../../domain/observation.ts';

export const toHealthObservation = (e: ChargerEventV1): HealthObservation | null => {
  const at = Instant.parse(e.occurredAt);
  if (!at.ok) return null;
  const base = { seq: e.seq, at: at.value };
  switch (e.type) {
    case 'ConnectorStatusReported':
      return { ...base, kind: 'StatusReported', evseId: e.data.evseId, availability: e.data.availability };
    case 'ChargerConnected':
      return { ...base, kind: 'Connected' };
    case 'ChargerDisconnected':
      return { ...base, kind: 'Disconnected' };
    default:
      return { ...base, kind: 'TimeAdvanced' };
  }
};
