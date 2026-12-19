import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type {
  ConcurrencyConflict,
  EvidenceFrame,
  IngestionTransaction,
  IngestionUnitOfWork,
} from '../../application/ports/ingestion-store.ts';
import type { FrameStream } from '../../domain/frame-stream.ts';
import type { ChargerEvent } from '../../domain/model.ts';

/**
 * In-memory unit of work with real commit/rollback semantics. Used by application tests, the
 * offline simulator and the shared contract suite (which also runs against Postgres), so the
 * fake cannot drift from the real adapter.
 */
export class InMemoryIngestionStore implements IngestionUnitOfWork {
  readonly streams = new Map<ChargerId, FrameStream>();
  readonly evidence: { chargerId: ChargerId; frame: EvidenceFrame }[] = [];
  readonly outbox: ChargerEvent[] = [];
  private readonly listeners: ((events: readonly ChargerEvent[]) => void)[] = [];

  /** Called after each commit with the events that would be relayed from the outbox. */
  onCommit(listener: (events: readonly ChargerEvent[]) => void): void {
    this.listeners.push(listener);
  }

  async run<T, E>(work: (tx: IngestionTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const streams = new Map<ChargerId, FrameStream>();
    const evidence: { chargerId: ChargerId; frame: EvidenceFrame }[] = [];
    const outbox: ChargerEvent[] = [];
    const tx: IngestionTransaction = {
      loadStream: async (id) => streams.get(id) ?? this.streams.get(id) ?? null,
      saveStream: async (stream, expectedVersion): Promise<Result<void, ConcurrencyConflict>> => {
        const current = streams.get(stream.chargerId) ?? this.streams.get(stream.chargerId);
        if ((current?.version ?? 0) !== expectedVersion)
          return err({ kind: 'ConcurrencyConflict', chargerId: stream.chargerId });
        streams.set(stream.chargerId, { ...stream, version: expectedVersion + 1 });
        return ok(undefined);
      },
      storeEvidence: async (chargerId, frames) => {
        for (const frame of frames) evidence.push({ chargerId, frame });
      },
      appendToOutbox: async (events) => {
        outbox.push(...events);
      },
    };
    const result = await work(tx);
    if (result.ok) {
      for (const [k, v] of streams) this.streams.set(k, v);
      this.evidence.push(...evidence);
      this.outbox.push(...outbox);
      for (const l of this.listeners) l(outbox);
    }
    return result;
  }
}
