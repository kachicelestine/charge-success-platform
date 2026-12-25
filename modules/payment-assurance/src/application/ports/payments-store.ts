import type { ChargerId, Instant, Result } from '@csp/shared-kernel';
import type { NumberedEvent, StationPayments } from '../../domain/station-payments.ts';

export type ConcurrencyConflict = { readonly kind: 'ConcurrencyConflict'; readonly chargerId: ChargerId };

export interface PaymentsTransaction {
  loadPayments(chargerId: ChargerId): Promise<StationPayments | null>;
  savePayments(state: StationPayments, expectedVersion: number): Promise<Result<void, ConcurrencyConflict>>;
  /** Transactional outbox: published as payment-findings.v1 after commit. */
  appendToOutbox(chargerId: ChargerId, events: readonly NumberedEvent[]): Promise<void>;
  /** Read model (CQRS-lite): each hold's latest finding, committed with the aggregate. */
  project(chargerId: ChargerId, events: readonly NumberedEvent[]): Promise<void>;
}

/**
 * A station that may need a tick, and its audit clock: the later of its event-time clock and its
 * last tick. The next tick goes on from there, so a station that stays quiet keeps moving.
 */
export type QuietStation = { readonly chargerId: ChargerId; readonly clock: Instant };

export interface PaymentsUnitOfWork {
  run<T, E>(work: (tx: PaymentsTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
  /** Every station with payments state, so a finished source can be flushed. */
  stations(): Promise<readonly ChargerId[]>;
  /**
   * Stations with a hold still to check whose state hasn't changed for `quietForMs` of real time
   * (the store's own clock): the candidates for a tick (spec §8).
   */
  quietStations(quietForMs: number): Promise<readonly QuietStation[]>;
}
