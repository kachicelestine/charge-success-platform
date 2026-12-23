import type { StatusInterval, TimeWindow } from '../../domain/status-time.ts';

/** One feed's status time for a window, as charger-health's status-time query returns it. */
export type FeedStatusTime = {
  readonly intervals: readonly StatusInterval[];
  /** Jumps in the feed's fact sequence: facts charger-health never saw. */
  readonly gaps: number;
  /** Status time is settled up to here (ISO 8601); nothing after it is in `intervals`. */
  readonly settledUntil: string | null;
};

/**
 * Where status time comes from. The composition root passes charger-health's `statusTimeQueries`,
 * whose result already has this shape (Conformist: compliance takes upstream facts as they are).
 */
export interface StatusTimeSource {
  statusTime(feedId: string, window: TimeWindow): Promise<FeedStatusTime | null>;
}
