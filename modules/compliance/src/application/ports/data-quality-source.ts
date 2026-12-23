import type { Instant } from '@csp/shared-kernel';
import type { TimeWindow } from '../../domain/status-time.ts';
import type { PollAttempt, PollCause } from '../../domain/unobserved-cause.ts';

/**
 * One feed's data quality for a window, as open-data-ingestion's `summariseDataQuality` returns it
 * (Conformist: compliance takes it as it is, and its result already has this shape).
 */
export type FeedDataQuality = {
  readonly polls: {
    readonly complete: number;
    readonly partial: number;
    readonly failed: number;
    readonly byCause: Readonly<Record<PollCause, number>>;
    readonly byKind: Readonly<Record<string, number>>;
  };
  /** Issue onsets by kind: each issue counts once, when it first appears. */
  readonly issues: Readonly<Partial<Record<string, number>>>;
  readonly evsesWithIssues: number;
  readonly vanished: number;
  /** EVSEs the last complete poll in the window listed; null when none was complete. */
  readonly evses: number | null;
  readonly freshness: {
    readonly polls: number;
    readonly medianAgeMinutes: number | null;
    readonly withoutTimestamp: number | null;
    readonly olderThanADay: number | null;
  };
  /** Polls from `attemptsFrom` to the window's end, oldest first. */
  readonly attempts: readonly PollAttempt[];
};

/** Where data quality comes from: the composition root wraps open-data-ingestion's log and query. */
export interface DataQualitySource {
  dataQuality(feedId: string, window: TimeWindow, attemptsFrom: Instant): Promise<FeedDataQuality | null>;
}
