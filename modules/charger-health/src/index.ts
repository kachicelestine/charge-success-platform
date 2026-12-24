/** Public API of the charger-health bounded context. */

export { createHealthBatchHandler } from './adapters/inbound/charger-events-batch-handler.ts';
export { toHealthObservation } from './adapters/inbound/observation-mapper.ts';
export { createPowerBatchHandler } from './adapters/inbound/power-batch-handler.ts';
export { toPowerObservation } from './adapters/inbound/power-observation-mapper.ts';
export { toPublishedObservation } from './adapters/inbound/status-observation-mapper.ts';
export {
  createStatusObservationsBatchHandler,
  type StatusBatchSummary,
} from './adapters/inbound/status-observations-batch-handler.ts';
export { InMemoryHealthStore } from './adapters/outbound/in-memory-health-store.ts';
export { InMemoryPowerStore } from './adapters/outbound/in-memory-power-store.ts';
export { InMemoryStatusTimeStore } from './adapters/outbound/in-memory-status-time-store.ts';
export { HEALTH_MIGRATIONS, HEALTH_SCHEMA } from './adapters/outbound/postgres/migrations.ts';
export { PostgresHealthStore } from './adapters/outbound/postgres/postgres-health-store.ts';
export { PostgresPowerStore } from './adapters/outbound/postgres/postgres-power-store.ts';
export { PostgresStatusTimeStore } from './adapters/outbound/postgres/postgres-status-time-store.ts';
export { type ApplyHealthEvents, applyHealthEvents } from './application/commands/apply-health-events.ts';
export { type ApplyPowerEvents, applyPowerEvents } from './application/commands/apply-power-events.ts';
export {
  type AppliedStatusObservations,
  type ApplyStatusObservations,
  applyStatusObservations,
} from './application/commands/apply-status-observations.ts';
export type {
  DayRange,
  HealthReadModel,
  InstantRange,
  OutageSegmentView,
  PortStateView,
  PortTimeAndOutages,
} from './application/ports/health-read-model.ts';
export type {
  ConcurrencyConflict,
  HealthTransaction,
  HealthUnitOfWork,
} from './application/ports/health-store.ts';
export type {
  PowerReadModel,
  SessionPowerFilter,
  SessionPowerView,
} from './application/ports/power-read-model.ts';
export type { PowerTransaction, PowerUnitOfWork } from './application/ports/power-store.ts';
export type {
  StatusTimeReadModel,
  StatusTimeTransaction,
  StatusTimeUnitOfWork,
  StoredTimeline,
  TimelineConflict,
} from './application/ports/status-time-store.ts';
export {
  type PowerQueries,
  type PowerSummary,
  powerQueries,
  summarisePower,
} from './application/queries/power.ts';
export {
  type FeedStatusTime,
  type StatusTimeQueries,
  statusTimeQueries,
} from './application/queries/status-time.ts';
export { type HealthQueries, healthQueries, type UptimeSummary } from './application/queries/uptime.ts';
export {
  applyPublishedObservations,
  type CoverageSegment,
  emptyFeedTimeline,
  type FeedTimeline,
  openParts,
  type PublishedObservation,
  STATUS_TIME_POLICY_V1,
  type StatusSegment,
  type StatusTimePolicy,
} from './domain/feed-timeline.ts';
export type { HealthObservation } from './domain/observation.ts';
export {
  type AccessHours,
  type EvseDescription,
  OCPI_STATUSES,
  type OcpiStatus,
  type PublishedStatus,
  statusLabel,
} from './domain/published-status.ts';
export {
  type Accrual,
  accrue,
  emptyStationHealth,
  type HealthEvent,
  type PortState,
  type StationHealth,
} from './domain/station-health.ts';
export {
  applyPowerObservation,
  type ChainLink,
  emptyStationPower,
  type OpenSession,
  POWER_POLICY_V1,
  type PowerEvent,
  type PowerObservation,
  type PowerPolicy,
  type PowerResult,
  type SessionPower,
  type StationPower,
  type SupplyVerdict,
} from './domain/station-power.ts';
export {
  type StatusInterval,
  type StatusTimeSummary,
  statusIntervals,
  summariseStatusTime,
  type TimeWindow,
} from './domain/status-time.ts';
export { addTime, neviUptime, type PortTime, zeroTime } from './domain/uptime.ts';
