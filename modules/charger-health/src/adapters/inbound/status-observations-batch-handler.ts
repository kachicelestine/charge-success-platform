import type { ContractValidator } from '@csp/event-contracts';
import type { Result } from '@csp/shared-kernel';
import type {
  AppliedStatusObservations,
  ApplyStatusObservations,
} from '../../application/commands/apply-status-observations.ts';
import type { TimelineConflict } from '../../application/ports/status-time-store.ts';
import type { PublishedObservation } from '../../domain/feed-timeline.ts';
import { toNotedObservation, toPublishedObservation } from './status-observation-mapper.ts';

type UseCase = (cmd: ApplyStatusObservations) => Promise<Result<AppliedStatusObservations, TimelineConflict>>;

export type StatusBatchSummary = {
  readonly invalid: number;
  readonly feeds: number;
  readonly applied: number;
  readonly segments: number;
  /** Feeds whose sequence jumped in this batch: facts were lost upstream. */
  readonly gaps: readonly { readonly feedId: string; readonly gaps: number }[];
};

/**
 * Consumes `status-observations.v1` (key = feedId). Records are grouped by feed and applied in
 * `seq` order; redelivered facts are skipped by the aggregate. A batch that can't be saved throws,
 * so the consumer redelivers it.
 *
 * `onGaps` hears about a feed's new gaps as soon as its transaction commits, before the next feed
 * is tried: if a later feed fails, the batch throws and the summary is lost, and on redelivery the
 * committed feed's facts are skipped, so its gaps would never be reported again.
 */
export const createStatusObservationsBatchHandler = (deps: {
  readonly apply: UseCase;
  readonly contracts: ContractValidator;
  readonly onInvalid?: (reason: string) => void;
  readonly onGaps?: (feedId: string, gaps: number) => void;
}) => {
  return async (
    messages: readonly { readonly key: string | null; readonly value: string }[],
  ): Promise<StatusBatchSummary> => {
    const byFeed = new Map<string, PublishedObservation[]>();
    let invalid = 0;
    const reject = (reason: string) => {
      invalid++;
      deps.onInvalid?.(reason);
    };
    for (const m of messages) {
      let json: unknown;
      try {
        json = JSON.parse(m.value);
      } catch {
        reject('not JSON');
        continue;
      }
      const checked = deps.contracts.check('status-observations.v1', json);
      const mapped = checked.ok ? toPublishedObservation(checked.value) : toNotedObservation(json);
      if (mapped === null) {
        reject(checked.ok ? 'unreadable polledAt' : checked.error.errors.join('; '));
        continue;
      }
      const list = byFeed.get(mapped.feedId) ?? [];
      list.push(mapped.observation);
      byFeed.set(mapped.feedId, list);
    }
    let applied = 0;
    let segments = 0;
    const gaps: { feedId: string; gaps: number }[] = [];
    for (const [feedId, observations] of byFeed) {
      observations.sort((a, b) => a.seq - b.seq);
      const r = await deps.apply({ feedId, observations });
      if (!r.ok) throw new Error(`FeedTimeline ${feedId} was saved by another writer`);
      applied += r.value.applied;
      segments += r.value.segments;
      if (r.value.gaps > 0) {
        gaps.push({ feedId, gaps: r.value.gaps });
        deps.onGaps?.(feedId, r.value.gaps);
      }
    }
    return { invalid, feeds: byFeed.size, applied, segments, gaps };
  };
};
