import type { ChargerId, Result } from '@csp/shared-kernel';
import type { PowerEvent, StationPower } from '../../domain/station-power.ts';
import type { ConcurrencyConflict } from './health-store.ts';

export interface PowerTransaction {
  loadPower(chargerId: ChargerId): Promise<StationPower | null>;
  savePower(state: StationPower, expectedVersion: number): Promise<Result<void, ConcurrencyConflict>>;
  /** Transactional outbox: published as `signals.v1` after commit. */
  appendToOutbox(chargerId: ChargerId, events: readonly PowerEvent[]): Promise<void>;
  /** Read model (CQRS-lite): one row per session summary, committed with the aggregate. */
  project(chargerId: ChargerId, events: readonly PowerEvent[]): Promise<void>;
}

export interface PowerUnitOfWork {
  run<T, E>(work: (tx: PowerTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
}
