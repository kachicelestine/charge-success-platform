import type { ChargerId, Result } from '@csp/shared-kernel';
import type { NumberedEvent, StationActivity } from '../../domain/station-activity.ts';

export type ConcurrencyConflict = { readonly kind: 'ConcurrencyConflict'; readonly chargerId: ChargerId };

export interface ChargingTransaction {
  loadActivity(chargerId: ChargerId): Promise<StationActivity | null>;
  saveActivity(state: StationActivity, expectedVersion: number): Promise<Result<void, ConcurrencyConflict>>;
  /** Transactional outbox: published as attempts.v1 and sessions.v1 after commit. */
  appendToOutbox(chargerId: ChargerId, events: readonly NumberedEvent[]): Promise<void>;
  /** Read-model projection (CQRS-lite), committed with the aggregate so queries never lag a save. */
  project(chargerId: ChargerId, events: readonly NumberedEvent[]): Promise<void>;
}

export interface ChargingUnitOfWork {
  run<T, E>(work: (tx: ChargingTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
}
