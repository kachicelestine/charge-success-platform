/** Public API of the charger-health bounded context. */

export { createHealthBatchHandler } from './adapters/inbound/charger-events-batch-handler.ts';
export { toHealthObservation } from './adapters/inbound/observation-mapper.ts';
export { InMemoryHealthStore } from './adapters/outbound/in-memory-health-store.ts';
export { HEALTH_MIGRATIONS, HEALTH_SCHEMA } from './adapters/outbound/postgres/migrations.ts';
export { PostgresHealthStore } from './adapters/outbound/postgres/postgres-health-store.ts';
export { type ApplyHealthEvents, applyHealthEvents } from './application/commands/apply-health-events.ts';
export type { DayRange, HealthReadModel, PortStateView } from './application/ports/health-read-model.ts';
export type {
  ConcurrencyConflict,
  HealthTransaction,
  HealthUnitOfWork,
} from './application/ports/health-store.ts';
export { type HealthQueries, healthQueries, type UptimeSummary } from './application/queries/uptime.ts';
export type { HealthObservation } from './domain/observation.ts';
export {
  type Accrual,
  accrue,
  emptyStationHealth,
  type HealthEvent,
  type PortState,
  type StationHealth,
} from './domain/station-health.ts';
export { addTime, neviUptime, type PortTime, zeroTime } from './domain/uptime.ts';
