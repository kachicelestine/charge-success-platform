import type { ChargerEventV1 } from '@csp/event-contracts';
import { Instant } from '@csp/shared-kernel';
import type { ChargerEvent } from '../../domain/model.ts';

/** Domain event → integration event (`charger-events.v1`). The only place the two meet. */
export const toChargerEventV1 = (e: ChargerEvent): ChargerEventV1 =>
  ({
    id: e.id,
    chargerId: e.chargerId,
    seq: e.seq,
    type: e.type,
    occurredAt: Instant.toIso(e.occurredAt),
    receivedAt: Instant.toIso(e.receivedAt),
    ocppVersion: e.ocppVersion,
    offline: e.offline,
    source: e.source,
    data: e.data,
  }) as ChargerEventV1;
