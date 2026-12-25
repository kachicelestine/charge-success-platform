/**
 * Public API of the ocpp-ingestion bounded context. Everything else is internal
 * (enforced by package "exports" and dependency-cruiser).
 */

export { toEvidenceFrame } from './adapters/inbound/frame-record-mapper.ts';
export {
  type BatchStats,
  ConcurrencyConflictError,
  createFramesBatchHandler,
  type InboundMessage,
} from './adapters/inbound/frames-batch-handler.ts';
export { toChargerEventV1 } from './adapters/outbound/charger-event-mapper.ts';
export { hmacTokenHasher } from './adapters/outbound/hmac-token-hasher.ts';
export { InMemoryIngestionStore } from './adapters/outbound/in-memory-ingestion-store.ts';
export {
  INGESTION_MIGRATIONS,
  INGESTION_SCHEMA,
} from './adapters/outbound/postgres/migrations.ts';
export { PostgresIngestionStore } from './adapters/outbound/postgres/postgres-ingestion-store.ts';
export { simulatedPseudonym, simulatedTokenHasher } from './adapters/outbound/simulated-token-hasher.ts';
export {
  type IngestFrames,
  type IngestFramesDeps,
  type IngestOutcome,
  ingestFrames,
} from './application/commands/ingest-frames.ts';
export { type IngestionObserver, silentObserver } from './application/ports/ingestion-observer.ts';
export type {
  ConcurrencyConflict,
  EvidenceFrame,
  IngestionTransaction,
  IngestionUnitOfWork,
} from './application/ports/ingestion-store.ts';
export type { TokenHasher } from './application/ports/token-hasher.ts';
export { emptyFrameStream, type FrameStream } from './domain/frame-stream.ts';
export type {
  ChargerEvent,
  ChargerEventType,
  InboundRecord,
  VehicleAdministration,
  VehicleSignature,
} from './domain/model.ts';
export { vehicleOf } from './domain/vehicle-id.ts';
export { DEFAULT_INGESTION_POLICY, type IngestionEvent, type IngestionPolicy } from './domain/work.ts';
