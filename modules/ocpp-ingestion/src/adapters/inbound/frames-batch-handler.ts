import type { ContractValidator, OcppFrameRecordV1 } from '@csp/event-contracts';
import { ChargerId } from '@csp/shared-kernel';
import type { IngestFrames, IngestOutcome } from '../../application/commands/ingest-frames.ts';
import type { ConcurrencyConflict, EvidenceFrame } from '../../application/ports/ingestion-store.ts';
import { toEvidenceFrame } from './frame-record-mapper.ts';

type UseCase = (
  cmd: IngestFrames,
) => Promise<{ ok: true; value: IngestOutcome } | { ok: false; error: ConcurrencyConflict }>;

export type InboundMessage = { readonly key: string | null; readonly value: string };
export type BatchStats = { published: number; dropped: number; invalid: number; chargers: number };

export class ConcurrencyConflictError extends Error {
  override readonly name = 'ConcurrencyConflictError';
}

/**
 * Inbound adapter for `ocpp.frames.v1`. It is transport-agnostic (the Kafka consumer, the
 * offline simulator and tests all call it): validate the contract, group by charger while
 * preserving per-charger order, then run one use-case call per charger.
 *
 * A concurrency conflict throws: the batch must not be acknowledged, so it is redelivered
 * and the high-water marks make the retry idempotent.
 */
export const createFramesBatchHandler = (deps: {
  readonly ingest: UseCase;
  readonly contracts: ContractValidator;
  readonly onInvalid?: (reason: string, message: InboundMessage) => void;
}) => {
  return async (messages: readonly InboundMessage[]): Promise<BatchStats> => {
    const byCharger = new Map<string, EvidenceFrame[]>();
    let invalid = 0;
    for (const m of messages) {
      let json: unknown;
      try {
        json = JSON.parse(m.value);
      } catch {
        invalid++;
        deps.onInvalid?.('NotJson', m);
        continue;
      }
      const checked = deps.contracts.check('ocpp.frames.v1', json);
      if (!checked.ok) {
        invalid++;
        deps.onInvalid?.(checked.error.errors.join('; '), m);
        continue;
      }
      const record: OcppFrameRecordV1 = checked.value;
      const frame = toEvidenceFrame(record);
      if (!frame) {
        invalid++;
        deps.onInvalid?.('BadTimestamp', m);
        continue;
      }
      const list = byCharger.get(record.chargerId) ?? [];
      list.push(frame);
      byCharger.set(record.chargerId, list);
    }

    const stats: BatchStats = { published: 0, dropped: 0, invalid, chargers: byCharger.size };
    for (const [raw, frames] of byCharger) {
      const chargerId = ChargerId(raw);
      if (!chargerId.ok) {
        stats.invalid += frames.length;
        continue;
      }
      const r = await deps.ingest({ chargerId: chargerId.value, frames });
      if (!r.ok) throw new ConcurrencyConflictError(`FrameStream ${raw} was saved by another writer`);
      stats.published += r.value.published;
      stats.dropped += r.value.dropped;
    }
    return stats;
  };
};
