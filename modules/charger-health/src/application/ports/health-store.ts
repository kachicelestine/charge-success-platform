import type { ChargerId, Result } from '@csp/shared-kernel';
import type { Accrual, HealthEvent, StationHealth } from '../../domain/station-health.ts';

export type ConcurrencyConflict = { readonly kind: 'ConcurrencyConflict'; readonly chargerId: ChargerId };

export interface HealthTransaction {
  loadHealth(chargerId: ChargerId): Promise<StationHealth | null>;
  saveHealth(state: StationHealth, expectedVersion: number): Promise<Result<void, ConcurrencyConflict>>;
  /** Adds accrued time to the per-port daily read model, records current port states, and opens and
   * closes outage segments from the port state changes. */
  project(
    chargerId: ChargerId,
    accruals: readonly Accrual[],
    events: readonly HealthEvent[],
    state: StationHealth,
  ): Promise<void>;
}

export interface HealthUnitOfWork {
  run<T, E>(work: (tx: HealthTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
}
