import type { Clock, Rng } from '@csp/shared-kernel';
import {
  DEFAULT_FEED_POLICY,
  decide,
  emptyFeedSnapshot,
  evolve,
  type FeedEvent,
  type FeedPolicy,
  type FeedSnapshot,
  type Poll,
  type PollOutcome,
} from '../../domain/feed-snapshot.ts';
import {
  DEFAULT_POLL_SCHEDULE,
  nextPollDelayMs,
  type PollSchedulePolicy,
} from '../../domain/poll-schedule.ts';
import type { FeedLog, PollRecord, RawArchive } from '../ports/feed-archive.ts';
import type { FeedDefinition, FeedSource, FetchFailure, RawPage } from '../ports/feed-source.ts';

export type PollSummary = {
  readonly outcome: PollOutcome['kind'];
  /** Set when the poll failed or stopped early. */
  readonly failureKind: FetchFailure['kind'] | 'StoppedEarly' | null;
  readonly durationMs: number;
  readonly pages: number;
  readonly bytes: number;
  readonly evses: number;
  readonly changed: number;
  readonly events: readonly FeedEvent[];
  /** How long to wait before polling this feed again. */
  readonly nextDelayMs: number;
};

export type RestoreSummary = { readonly records: number; readonly evses: number; readonly seq: number };

export type FeedPollerDeps = {
  readonly feed: FeedDefinition;
  readonly source: FeedSource;
  readonly archive: RawArchive;
  readonly log: FeedLog;
  readonly clock: Clock;
  readonly rng: Rng;
  readonly policy?: FeedPolicy;
  readonly schedule?: PollSchedulePolicy;
};

export type FeedPoller = {
  /** Rebuilds the feed's state from its log. Call once, before the first poll. */
  restore(): Promise<RestoreSummary>;
  /**
   * One poll, in an order that keeps the log honest: fetch, archive the raw bodies, decide the
   * facts, append them, then move state on. If archiving or appending throws, state is unchanged
   * and nothing is half-recorded: the next poll decides again from the same state.
   */
  pollOnce(): Promise<PollSummary>;
  snapshot(): FeedSnapshot;
};

const bytesOf = (pages: readonly RawPage[]): number => pages.reduce((n, p) => n + p.body.byteLength, 0);

export const createFeedPoller = (deps: FeedPollerDeps): FeedPoller => {
  const policy = deps.policy ?? DEFAULT_FEED_POLICY;
  const schedule = deps.schedule ?? DEFAULT_POLL_SCHEDULE;
  const intervalMs = deps.feed.intervalSeconds * 1_000;
  let state = emptyFeedSnapshot(deps.feed.id);
  let consecutiveFailures = 0;

  return {
    async restore() {
      const records = await deps.log.load(deps.feed.id);
      let next = emptyFeedSnapshot(deps.feed.id);
      for (const r of records) {
        const first = r.events[0];
        // A gap means the log lost a record it had acknowledged: a bug or a damaged disk, not data.
        if (first === undefined || first.seq !== next.seq + 1)
          throw new Error(
            `feed ${deps.feed.id}: log record at ${r.polledAt} starts at seq ${first?.seq} after ${next.seq}`,
          );
        next = evolve(next, r.events);
      }
      state = next;
      return { records: records.length, evses: Object.keys(state.evses).length, seq: state.seq };
    },

    async pollOnce() {
      const polledAt = deps.clock.now();
      const fetched = await deps.source.fetch(deps.feed);
      const durationMs = Math.max(0, deps.clock.now() - polledAt);

      const pages = fetched.ok ? fetched.value.pages : fetched.error.pages;
      const outcome: PollOutcome = fetched.ok
        ? fetched.value.stoppedEarly === null
          ? { kind: 'Complete', ...fetched.value.content }
          : { kind: 'Partial', failure: fetched.value.stoppedEarly, ...fetched.value.content }
        : { kind: 'Failed', failure: `${fetched.error.kind}: ${fetched.error.detail}` };

      const archived = await deps.archive.save(deps.feed.id, pages);
      const poll: Poll = { polledAt, durationMs, outcome };
      const events = decide(state, poll, policy);
      const record: PollRecord = { feedId: deps.feed.id, polledAt, pages: archived, events };
      await deps.log.append(record);
      state = evolve(state, events);

      // Anything short of a complete read backs off: a server that cut us off mid-feed wants less, not more.
      consecutiveFailures = outcome.kind === 'Complete' ? 0 : consecutiveFailures + 1;
      const retryAfterMs = fetched.ok ? null : fetched.error.retryAfterMs;
      const polled = events[events.length - 1];
      return {
        outcome: outcome.kind,
        failureKind: fetched.ok
          ? fetched.value.stoppedEarly === null
            ? null
            : 'StoppedEarly'
          : fetched.error.kind,
        durationMs,
        pages: pages.length,
        bytes: bytesOf(pages),
        evses: polled?.type === 'FeedPolled' ? polled.evses : 0,
        changed: polled?.type === 'FeedPolled' ? polled.changed : 0,
        events,
        nextDelayMs: nextPollDelayMs(
          intervalMs,
          consecutiveFailures,
          retryAfterMs,
          deps.rng.next(),
          schedule,
        ),
      };
    },

    snapshot: () => state,
  };
};
