import { type ChargerId, ok, type Result } from '@csp/shared-kernel';
import { acceptRecord, emptyFrameStream } from '../../domain/frame-stream.ts';
import type { ChargerEvent } from '../../domain/model.ts';
import { redactVehicleIds } from '../../domain/vehicle-id.ts';
import type { IngestionEvent, IngestionPolicy } from '../../domain/work.ts';
import type { IngestionObserver } from '../ports/ingestion-observer.ts';
import type { ConcurrencyConflict, EvidenceFrame, IngestionUnitOfWork } from '../ports/ingestion-store.ts';
import type { TokenHasher } from '../ports/token-hasher.ts';

export type IngestFrames = { readonly chargerId: ChargerId; readonly frames: readonly EvidenceFrame[] };
export type IngestOutcome = { readonly published: number; readonly dropped: number };

export type IngestFramesDeps = {
  readonly uow: IngestionUnitOfWork;
  readonly tokens: TokenHasher;
  readonly observer: IngestionObserver;
  readonly policy: IngestionPolicy;
};

/**
 * Use case: apply a batch of one charger's mirrored frames. Pseudonymise vehicle IDs first, so the
 * aggregate reads and the store keeps only what a replay of the evidence will read (ADR 0013). Load
 * the FrameStream, let the aggregate decide, then save it, the evidence and the outbox in one
 * transaction. No business rules here — orchestration only.
 */
export const ingestFrames =
  (deps: IngestFramesDeps) =>
  async (cmd: IngestFrames): Promise<Result<IngestOutcome, ConcurrencyConflict>> => {
    const domainDeps = { hashToken: (raw: string) => deps.tokens.hash(raw), policy: deps.policy };
    const pseudonym = (id: string) => deps.tokens.pseudonym(id);
    const frames = cmd.frames.map((f) => {
      const r = redactVehicleIds(f.record, f.raw, pseudonym);
      return r.record === f.record && r.raw === f.raw ? f : { ...f, record: r.record, raw: r.raw };
    });
    const result = await deps.uow.run(async (tx) => {
      const loaded = (await tx.loadStream(cmd.chargerId)) ?? emptyFrameStream(cmd.chargerId);
      let stream = loaded;
      const published: ChargerEvent[] = [];
      const notes: IngestionEvent[] = [];
      for (const frame of frames) {
        const r = acceptRecord(stream, frame.record, domainDeps);
        stream = r.stream;
        for (const e of r.events) {
          if (e.type === 'ChargerEventNormalised') published.push(e.event);
          else notes.push(e);
        }
      }
      const saved = await tx.saveStream(stream, loaded.version);
      if (!saved.ok) return saved;
      await tx.storeEvidence(cmd.chargerId, frames);
      await tx.appendToOutbox(published);
      return ok({ published, notes });
    });
    if (!result.ok) return result;
    deps.observer.observe(cmd.chargerId, result.value.notes);
    return ok({ published: result.value.published.length, dropped: result.value.notes.length });
  };
