import type { ChargerId, Result } from '@csp/shared-kernel';
import type { Accrual, HealthEvent, StationHealth } from '../../domain/station-health.ts';

export type ConcurrencyConflict = { readonly kind: 'ConcurrencyConflict'; readonly chargerId: ChargerId };

export interface HealthTransaction {
  loadHealth(chargerId: ChargerId): Promise<StationHealth | null>;
  saveHealth(state: StationHealth, expectedVersion: number): Promise<Result<void, ConcurrencyConflict>>;
  /**
   * Adds accrued time to the per-port daily read model, records current port states, and opens and
   * closes outage segments from the port state changes. `previousSeq` is the aggregate's `lastSeq`
   * before these events. The store keeps, per charger, the last seq its segments reflect; when the two
   * differ, a writer that doesn't keep segments (an older version) moved the aggregate in between, so
   * the charger's open segments are dropped before these changes apply: their ends were never seen,
   * and closing them now would span time the port was up (ADR 0023).
   */
  project(
    chargerId: ChargerId,
    accruals: readonly Accrual[],
    events: readonly HealthEvent[],
    state: StationHealth,
    previousSeq: number,
  ): Promise<void>;
}

export interface HealthUnitOfWork {
  run<T, E>(work: (tx: HealthTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
}
