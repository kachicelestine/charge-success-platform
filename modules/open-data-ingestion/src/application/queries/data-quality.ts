import type { Instant } from '@csp/shared-kernel';
import type { DataQualityIssue, FeedEvent } from '../../domain/feed-snapshot.ts';
import {
  DEFAULT_POLL_SCHEDULE,
  nextPollDelayMs,
  type PollSchedulePolicy,
} from '../../domain/poll-schedule.ts';

/**
 * Why a poll did or didn't produce a complete read, as far as the evidence goes. The point is
 * fairness: a feed is held responsible only for what it provably did.
 * - `Ok`: complete.
 * - `NotReached`: the request never left the collector's network (no DNS answer, no route out). Ours.
 * - `Refused`: the feed answered, and the answer was an error or unusable. The feed's.
 * - `Uncertain`: a timeout or a dropped connection: it may or may not have reached the feed.
 */
export type PollCause = 'Ok' | 'NotReached' | 'Refused' | 'Uncertain';

export type PollAttempt = {
  readonly at: Instant;
  readonly outcome: 'Complete' | 'Partial' | 'Failed';
  readonly cause: PollCause;
  /**
   * While the collector was backing off after this poll (failed polls in a row), the latest its next
   * poll was due: the poll's end plus the longest delay the schedule allows. Null when it wasn't
   * backing off, when every failure in the row was its own network's (a collector from before
   * ADR 0018 backed off on those too: that wait is ours), or when the feed's interval wasn't given.
   */
  readonly backoffUntil: Instant | null;
};

type FeedPolled = Extract<FeedEvent, { type: 'FeedPolled' }>;

/** Failure texts are `<FetchProblem kind>: <detail>` (poll-feed.ts). */
const REFUSED = new Set(['Http', 'RateLimited', 'NotJson', 'NotLocations', 'NotDatex', 'Incomplete']);
/** The error codes ADR 0018 treats as never having left this machine's network. */
const NOT_REACHED = /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN)\b/;

/**
 * Logs written before ADR 0018 have no `unreached` mark and file those failures under `Network`, so
 * a `Network` failure whose detail names one of the same error codes counts as not reached too.
 */
export const pollCause = (e: FeedPolled): PollCause => {
  if (e.outcome === 'Complete') return 'Ok';
  if (e.unreached === true) return 'NotReached';
  const failure = e.failure ?? '';
  const kind = failure.slice(0, Math.max(0, failure.indexOf(':')));
  if (kind === 'Unreachable') return 'NotReached';
  if (kind === 'Network' && NOT_REACHED.test(failure)) return 'NotReached';
  if (REFUSED.has(kind)) return 'Refused';
  return 'Uncertain';
};

export type FeedDataQuality = {
  readonly feedId: string;
  readonly window: { readonly from: Instant; readonly to: Instant };
  readonly polls: {
    readonly complete: number;
    readonly partial: number;
    readonly failed: number;
    readonly byCause: Readonly<Record<PollCause, number>>;
    /** Failures and early stops by FetchProblem kind (`Http`, `Network`, …), never by detail. */
    readonly byKind: Readonly<Record<string, number>>;
  };
  /**
   * Data-quality issues first seen in the window, by kind. The feed's state raises each issue once,
   * when it appears, so a timestamp missing for a week counts once, not once per poll.
   */
  readonly issues: Readonly<Partial<Record<DataQualityIssue['kind'], number>>>;
  /** EVSEs with at least one issue in the window. */
  readonly evsesWithIssues: number;
  /** EVSEs a complete poll stopped listing, in the window. */
  readonly vanished: number;
  /** EVSEs the last complete poll in the window listed; null when none was complete. */
  readonly evses: number | null;
  /**
   * The feed's own timestamps, from complete polls in the window: the median of each poll's median
   * age, and the mean share of EVSEs without a timestamp or with one older than a day.
   */
  readonly freshness: {
    readonly polls: number;
    readonly medianAgeMinutes: number | null;
    readonly withoutTimestamp: number | null;
    readonly olderThanADay: number | null;
  };
  /**
   * Every poll from `attemptsFrom` (default: the window's start) to its end, oldest first. The last
   * poll before `attemptsFrom` comes first when the collector was still backing off from it then:
   * a Retry-After can be longer than any lookback, and that wait is not the collector's downtime.
   */
  readonly attempts: readonly PollAttempt[];
};

const median = (xs: readonly number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
};
const mean = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Pure: one feed's data quality over a window, from its facts in `seq` order. Facts outside the
 * window are skipped, so the whole log can be passed in. `attemptsFrom` reaches back before the
 * window for attempts only: whether the window's first minutes were observed depends on polls made
 * just before it, and on a backoff still running from an earlier one.
 */
export const summariseDataQuality = (
  feedId: string,
  events: Iterable<FeedEvent>,
  window: { readonly from: Instant; readonly to: Instant },
  options: {
    readonly attemptsFrom?: Instant;
    /** The feed's poll interval, from its catalogue entry: needed to say when a backoff ended. */
    readonly intervalMs?: number;
    readonly schedule?: PollSchedulePolicy;
  } = {},
): FeedDataQuality => {
  const attemptsFrom = Math.min(options.attemptsFrom ?? window.from, window.from);
  const schedule = options.schedule ?? DEFAULT_POLL_SCHEDULE;
  // Counted as the feed's state counts them (feed-snapshot.ts): a complete read resets, an
  // unreached poll changes nothing (ADR 0018), anything else adds one.
  let failuresInARow = 0;
  /** Whether the row includes a failure that may have been the feed's, not only our network's. */
  let rowNotOnlyOurs = false;
  const byCause: Record<PollCause, number> = { Ok: 0, NotReached: 0, Refused: 0, Uncertain: 0 };
  const byKind: Record<string, number> = {};
  const issues: Partial<Record<DataQualityIssue['kind'], number>> = {};
  const withIssues = new Set<string>();
  const attempts: PollAttempt[] = [];
  /** The latest poll before `attemptsFrom`: only its wait can reach past it, the next poll ends any other. */
  let lastBefore: PollAttempt | null = null;
  const ages: number[] = [];
  const without: number[] = [];
  const older: number[] = [];
  let complete = 0;
  let partial = 0;
  let failed = 0;
  let vanished = 0;
  let evses: number | null = null;

  for (const e of events) {
    if (e.polledAt >= window.to) continue;
    if (e.type === 'FeedPolled') {
      const cause = pollCause(e);
      failuresInARow =
        e.outcome === 'Complete' ? 0 : e.unreached === true ? failuresInARow : failuresInARow + 1;
      rowNotOnlyOurs = failuresInARow > 0 && (rowNotOnlyOurs || cause === 'Refused' || cause === 'Uncertain');
      const backoffUntil =
        failuresInARow > 0 && rowNotOnlyOurs && options.intervalMs !== undefined
          ? ((e.polledAt +
              e.durationMs +
              // The largest delay jitter can give: the schedule's random draw is below 1.
              nextPollDelayMs(options.intervalMs, failuresInARow, e.retryAfterMs, 1, schedule)) as Instant)
          : null;
      const attempt: PollAttempt = { at: e.polledAt, outcome: e.outcome, cause, backoffUntil };
      if (e.polledAt >= attemptsFrom) attempts.push(attempt);
      else lastBefore = attempt;
    }
    if (e.polledAt < window.from) continue;
    switch (e.type) {
      case 'FeedPolled': {
        const cause = pollCause(e);
        byCause[cause]++;
        if (e.outcome === 'Complete') evses = e.evses;
        if (e.outcome === 'Complete') complete++;
        else {
          if (e.outcome === 'Partial') partial++;
          else failed++;
          const failure = e.failure ?? '';
          const kind = failure.includes(':') ? failure.slice(0, failure.indexOf(':')) : 'Unknown';
          byKind[kind] = (byKind[kind] ?? 0) + 1;
        }
        if (e.outcome === 'Complete' && e.freshness !== null && e.evses > 0) {
          if (e.freshness.medianAgeMinutes !== null) ages.push(e.freshness.medianAgeMinutes);
          without.push(e.freshness.withoutTimestamp / e.evses);
          older.push(e.freshness.olderThanADay / e.evses);
        }
        break;
      }
      case 'DataQualityIssueFound':
        issues[e.issue.kind] = (issues[e.issue.kind] ?? 0) + 1;
        if (e.evseKey !== null) withIssues.add(e.evseKey);
        break;
      case 'EvseVanished':
        vanished++;
        break;
      default:
        break;
    }
  }
  if (lastBefore?.backoffUntil != null && lastBefore.backoffUntil > attemptsFrom)
    attempts.unshift(lastBefore);
  return {
    feedId,
    window,
    polls: { complete, partial, failed, byCause, byKind },
    issues,
    evsesWithIssues: withIssues.size,
    vanished,
    evses,
    freshness: {
      polls: without.length,
      medianAgeMinutes: median(ages),
      withoutTimestamp: mean(without),
      olderThanADay: mean(older),
    },
    attempts,
  };
};
