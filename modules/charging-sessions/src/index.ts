/** Public API of the charging-sessions bounded context (core domain). */

export { createChargerEventsBatchHandler } from './adapters/inbound/charger-events-batch-handler.ts';
export { toObservation } from './adapters/inbound/observation-mapper.ts';
export {
  attemptSnapshot,
  type OutboundMessage,
  sessionSnapshot,
  toAttemptView,
  toIntegrationEvents,
} from './adapters/outbound/contract-mapper.ts';
export { InMemoryChargingStore } from './adapters/outbound/in-memory-charging-store.ts';
export { CHARGING_MIGRATIONS, CHARGING_SCHEMA } from './adapters/outbound/postgres/migrations.ts';
export { PostgresChargingStore } from './adapters/outbound/postgres/postgres-charging-store.ts';
export {
  type ApplyChargerEvents,
  applyChargerEvents,
} from './application/commands/apply-charger-events.ts';
export type {
  AttemptFilter,
  AttemptView,
  ChargingReadModel,
  Range,
} from './application/ports/charging-read-model.ts';
export type {
  ChargingTransaction,
  ChargingUnitOfWork,
  ConcurrencyConflict,
} from './application/ports/charging-store.ts';
export {
  type ChargingQueries,
  chargingQueries,
  type MetricSummary,
} from './application/queries/charging-metrics.ts';
export type { FailureReason } from './domain/attempt.ts';
export {
  attemptSuccessRate,
  countOutcome,
  emptyCounts,
  ftcsr,
  type OutcomeCounts,
} from './domain/metrics.ts';
export type { Observation } from './domain/observation.ts';
export {
  type ChargingPolicies,
  DEFAULT_POLICIES,
  FIRST_ATTEMPT_POLICY_V1,
  SUCCESS_POLICY_V1,
  type SuccessPolicy,
} from './domain/policies.ts';
export { emptyStationActivity, type StationActivity } from './domain/station-activity.ts';
