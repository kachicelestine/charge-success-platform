import type { ChargerId, Result } from '@csp/shared-kernel';
import type { FrameStream } from '../../domain/frame-stream.ts';
import type { ChargerEvent, InboundRecord } from '../../domain/model.ts';

export type ConcurrencyConflict = { readonly kind: 'ConcurrencyConflict'; readonly chargerId: ChargerId };

/** A raw frame kept as evidence: classifications and compliance exclusions point back to it. */
export type EvidenceFrame = { readonly record: InboundRecord; readonly raw: string | null };

/** Everything one batch changes, committed atomically (aggregate + evidence + outbox). */
export interface IngestionTransaction {
  loadStream(chargerId: ChargerId): Promise<FrameStream | null>;
  /** Optimistic concurrency: fails if another writer saved since `expectedVersion` (e.g. a zombie consumer). */
  saveStream(stream: FrameStream, expectedVersion: number): Promise<Result<void, ConcurrencyConflict>>;
  storeEvidence(chargerId: ChargerId, frames: readonly EvidenceFrame[]): Promise<void>;
  /** Transactional outbox: published as `charger-events.v1` after commit. */
  appendToOutbox(events: readonly ChargerEvent[]): Promise<void>;
}

export interface IngestionUnitOfWork {
  /** Runs `work` in one transaction; commits on Ok, rolls back on Err or throw. */
  run<T, E>(work: (tx: IngestionTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
}
