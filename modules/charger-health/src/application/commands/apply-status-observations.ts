import { ok, type Result } from '@csp/shared-kernel';
import {
  applyPublishedObservations,
  emptyFeedTimeline,
  type PublishedObservation,
  type StatusTimePolicy,
} from '../../domain/feed-timeline.ts';
import type { StatusTimeUnitOfWork, TimelineConflict } from '../ports/status-time-store.ts';

export type ApplyStatusObservations = {
  readonly feedId: string;
  readonly observations: readonly PublishedObservation[];
};

export type AppliedStatusObservations = {
  /** Facts newly applied; redelivered ones are skipped. */
  readonly applied: number;
  readonly segments: number;
  /** New jumps in the feed's `seq`. */
  readonly gaps: number;
};

/** Use case: fold a feed's facts into its FeedTimeline; save it and the closed segments atomically. */
export const applyStatusObservations =
  (deps: { readonly uow: StatusTimeUnitOfWork; readonly policy: StatusTimePolicy }) =>
  async (cmd: ApplyStatusObservations): Promise<Result<AppliedStatusObservations, TimelineConflict>> =>
    deps.uow.run(async (tx) => {
      const loaded = (await tx.loadTimeline(cmd.feedId)) ?? emptyFeedTimeline(cmd.feedId, deps.policy);
      const r = applyPublishedObservations(loaded, cmd.observations, deps.policy);
      if (r.state === loaded) return ok({ applied: 0, segments: 0, gaps: 0 });
      const saved = await tx.saveTimeline(r.state, loaded.version);
      if (!saved.ok) return saved;
      await tx.project(cmd.feedId, r.segments, r.coverage);
      return ok({
        applied: r.state.lastSeq - loaded.lastSeq,
        segments: r.segments.length,
        gaps: r.state.gaps - loaded.gaps,
      });
    });
