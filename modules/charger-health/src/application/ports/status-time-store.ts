import type { Result } from '@csp/shared-kernel';
import type { CoverageSegment, FeedTimeline, StatusSegment } from '../../domain/feed-timeline.ts';
import type { TimeWindow } from '../../domain/status-time.ts';

export type TimelineConflict = { readonly kind: 'ConcurrencyConflict'; readonly feedId: string };

export interface StatusTimeTransaction {
  loadTimeline(feedId: string): Promise<FeedTimeline | null>;
  saveTimeline(state: FeedTimeline, expectedVersion: number): Promise<Result<void, TimelineConflict>>;
  /** Appends closed segments. Each is closed exactly once, because facts apply at most once. */
  project(
    feedId: string,
    segments: readonly StatusSegment[],
    coverage: readonly CoverageSegment[],
  ): Promise<void>;
}

export interface StatusTimeUnitOfWork {
  run<T, E>(work: (tx: StatusTimeTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>>;
}

/** A feed's timeline and its closed segments that overlap a window, unclipped. */
export type StoredTimeline = {
  readonly timeline: FeedTimeline;
  readonly segments: readonly StatusSegment[];
  readonly coverage: readonly CoverageSegment[];
};

export interface StatusTimeReadModel {
  /** Feeds with a timeline, in code-unit order. */
  feeds(): Promise<readonly string[]>;
  load(feedId: string, window: TimeWindow): Promise<StoredTimeline | null>;
}
