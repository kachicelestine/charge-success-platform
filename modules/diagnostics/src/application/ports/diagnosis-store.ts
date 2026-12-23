import type { ChargerId, Result } from '@csp/shared-kernel';
import type { NumberedEvent, StationDiagnosis } from '../../domain/station-diagnosis.ts';

export type ConcurrencyConflict = { readonly kind: 'ConcurrencyConflict'; readonly chargerId: ChargerId };

export interface DiagnosisTransaction {
  loadDiagnosis(chargerId: ChargerId): Promise<StationDiagnosis | null>;
  saveDiagnosis(state: StationDiagnosis, expectedVersion: number): Promise<Result<void, ConcurrencyConflict>>;
  /** Transactional outbox: published as failures.v1 after commit. */
  appendToOutbox(chargerId: ChargerId, events: readonly NumberedEvent[]): Promise<void>;
  /** Read model (CQRS-lite): each attempt's latest answer, committed with the aggregate. */
  project(chargerId: ChargerId, events: readonly NumberedEvent[]): Promise<void>;
}

export interface DiagnosisUnitOfWork {
  run<T, E>(work: (tx: DiagnosisTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
  /** Every station with a diagnosis, so a finished or idle source can be flushed. */
  stations(): Promise<readonly ChargerId[]>;
}
