import { Instant } from '@csp/shared-kernel';
import { openParts } from '../../domain/feed-timeline.ts';
import {
  type StatusInterval,
  type StatusTimeSummary,
  statusIntervals,
  summariseStatusTime,
  type TimeWindow,
} from '../../domain/status-time.ts';
import type { StatusTimeReadModel } from '../ports/status-time-store.ts';

export type FeedStatusTime = {
  readonly feedId: string;
  readonly policy: string;
  /** Status time is settled up to here (the newest fact applied); nothing after it is counted. */
  readonly settledUntil: string | null;
  /** Jumps in the feed's `seq`. Above zero, the timeline missed facts and a report must say so. */
  readonly gaps: number;
  readonly intervals: readonly StatusInterval[];
  readonly summary: StatusTimeSummary;
};

export type StatusTimeQueries = {
  feeds(): Promise<readonly string[]>;
  statusTime(feedId: string, window: TimeWindow): Promise<FeedStatusTime | null>;
};

/** Status time of one feed in a window: closed segments plus the open ones, settled at the clock. */
export const statusTimeQueries = (readModel: StatusTimeReadModel): StatusTimeQueries => ({
  feeds: () => readModel.feeds(),
  async statusTime(feedId, window) {
    const stored = await readModel.load(feedId, window);
    if (stored === null) return null;
    const open = openParts(stored.timeline);
    // One order whatever the store: by EVSE in code-unit order, then time.
    const segments = [...stored.segments, ...open.segments].sort((a, b) =>
      a.evseKey < b.evseKey ? -1 : a.evseKey > b.evseKey ? 1 : a.from - b.from,
    );
    const intervals = statusIntervals(segments, [...stored.coverage, ...open.coverage], window);
    return {
      feedId,
      policy: stored.timeline.policy,
      settledUntil: stored.timeline.clock === null ? null : Instant.toIso(stored.timeline.clock),
      gaps: stored.timeline.gaps,
      intervals,
      summary: summariseStatusTime(intervals),
    };
  },
});
