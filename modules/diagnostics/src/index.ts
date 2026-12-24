/** Public API of the diagnostics bounded context (core domain): who failed. */

export {
  createDiagnosisAttemptsHandler,
  createDiagnosisChargerEventsHandler,
  createDiagnosisSignalsHandler,
} from './adapters/inbound/batch-handlers.ts';
export { toFact, toFailedAttempt, toSupply } from './adapters/inbound/fact-mapper.ts';
export {
  failureSnapshot,
  type OutboundMessage,
  toFailureView,
  toIntegrationEvents,
} from './adapters/outbound/contract-mapper.ts';
export { InMemoryDiagnosisStore } from './adapters/outbound/in-memory-diagnosis-store.ts';
export { DIAGNOSTICS_MIGRATIONS, DIAGNOSTICS_SCHEMA } from './adapters/outbound/postgres/migrations.ts';
export { PostgresDiagnosisStore } from './adapters/outbound/postgres/postgres-diagnosis-store.ts';
export { type Diagnose, diagnose, flushAll } from './application/commands/diagnose.ts';
export type {
  DiagnosisReadModel,
  FailureFilter,
  FailureView,
} from './application/ports/diagnosis-read-model.ts';
export type {
  ConcurrencyConflict,
  DiagnosisTransaction,
  DiagnosisUnitOfWork,
} from './application/ports/diagnosis-store.ts';
export {
  type AttributionSummary,
  type DiagnosisQueries,
  type DomainCounts,
  diagnosisQueries,
  summariseCounts,
  summariseFailures,
} from './application/queries/attribution-summary.ts';
export type {
  Attribution,
  Confidence,
  Domain,
  FailedAttempt,
  FaultDomain,
  NextAction,
  UnknownReason,
} from './domain/attribution.ts';
export {
  ATTRIBUTION_POLICY_V1,
  ATTRIBUTION_POLICY_V2,
  type AttributionPolicy,
  attribute,
  DEFAULT_ATTRIBUTION_POLICY,
} from './domain/attribution-policy.ts';
export type { Fact } from './domain/fact.ts';
export { MREC_CODES, OCPP_FAULT_CODES } from './domain/mrec.ts';
export {
  type DiagnosisInput,
  emptyStationDiagnosis,
  type FailureCase,
  type StationDiagnosis,
} from './domain/station-diagnosis.ts';
export type { SessionSupply, SupplyVerdict } from './domain/supply.ts';
