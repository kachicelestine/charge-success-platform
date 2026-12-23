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
import type {
  FeedDefinition,
  FeedSource,
  FetchFailure,
  FetchProblem,
  RawPage,
} from '../ports/feed-source.ts';

export type PollSummary = {
  readonly outcome: PollOutcome['kind'];
  /** Why the poll failed or stopped early; null when it completed. */
  readonly failureKind: FetchFailure['kind'] | null;
  readonly durationMs: number;
  /** Responses this poll received; a reused document is not counted. */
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
  /** Repairs the feed's log, then rebuilds the feed's state from it. Call once, before the first poll. */
  restore(): Promise<RestoreSummary>;
  /**
   * One poll, in an order that keeps the log honest: fetch, archive the raw bodies, decide the
   * facts, append them, then move state on. If archiving or appending throws, state is unchanged
   * and nothing is half-recorded: the next poll decides again from the same state.
   */
  pollOnce(): Promise<PollSummary>;
  /**
   * After `restore`: how long to wait before the first poll, so a restart keeps the schedule the
   * log implies (the interval, any backoff, and the server's Retry-After), counted from the end of
   * the last poll. 0 for a feed that has never been polled.
   */
  resumeDelayMs(): number;
  snapshot(): FeedSnapshot;
};

const received = (pages: readonly RawPage[]): readonly RawPage[] => pages.filter((p) => !p.reused);
const bytesOf = (pages: readonly RawPage[]): number => pages.reduce((n, p) => n + p.body.byteLength, 0);

export const createFeedPoller = (deps: FeedPollerDeps): FeedPoller => {
  const policy = deps.policy ?? DEFAULT_FEED_POLICY;
  const schedule = deps.schedule ?? DEFAULT_POLL_SCHEDULE;
  const intervalMs = deps.feed.intervalSeconds * 1_000;
  let state = emptyFeedSnapshot(deps.feed.id);
  const delayAfter = (s: FeedSnapshot): number =>
    nextPollDelayMs(intervalMs, s.consecutiveFailures, s.retryAfterMs, deps.rng.next(), schedule);

  return {
    async restore() {
      // This poller is the log's only writer, so its start-up is where a crash's half-line goes.
      await deps.log.repair(deps.feed.id);
      let next = emptyFeedSnapshot(deps.feed.id);
      let records = 0;
      for await (const r of deps.log.read(deps.feed.id)) {
        records++;
        // Every fact must be this feed's and the very next number. A gap or a repeat means the log
        // lost or duplicated something it had acknowledged: a bug or a damaged disk, not data.
        if (r.events.length === 0)
          throw new Error(
            `feed ${deps.feed.id}: log record at ${r.polledAt} has no facts after seq ${next.seq}`,
          );
        r.events.forEach((e, i) => {
          if (e.feedId !== deps.feed.id || e.seq !== next.seq + i + 1)
            throw new Error(
              `feed ${deps.feed.id}: log record at ${r.polledAt} has ${e.feedId} seq ${e.seq} where seq ${next.seq + i + 1} belongs`,
            );
        });
        next = evolve(next, r.events);
      }
      state = next;
      return { records, evses: Object.keys(state.evses).length, seq: state.seq };
    },

    async pollOnce() {
      const polledAt = deps.clock.now();
      const fetched = await deps.source.fetch(deps.feed);
      const durationMs = Math.max(0, deps.clock.now() - polledAt);

      const pages = fetched.ok ? fetched.value.pages : fetched.error.pages;
      const problem = fetched.ok ? fetched.value.stoppedEarly : fetched.error;
      const describe = (p: FetchProblem): string => `${p.kind}: ${p.detail}`;
      const outcome: PollOutcome = fetched.ok
        ? fetched.value.stoppedEarly === null
          ? { kind: 'Complete', ...fetched.value.content }
          : { kind: 'Partial', failure: describe(fetched.value.stoppedEarly), ...fetched.value.content }
        : {
            kind: 'Failed',
            failure: describe(fetched.error),
            ...(fetched.error.kind === 'Unreachable' ? { unreached: true as const } : {}),
          };
      // A Retry-After counts wherever it came: on the first page or one cut off mid-feed.
      const retryAfterMs = problem?.retryAfterMs ?? null;

      const archived = await deps.archive.save(deps.feed.id, pages);
      const poll: Poll = {
        polledAt,
        durationMs,
        outcome,
        ...(retryAfterMs === null ? {} : { retryAfterMs }),
      };
      const events = decide(state, poll, policy);
      const record: PollRecord = { feedId: deps.feed.id, polledAt, pages: archived, events };
      await deps.log.append(record);
      state = evolve(state, events);

      // Anything short of a complete read backs off (the state counts it): a server that cut us off
      // mid-feed wants less, not more. A request that never left this machine's network is the
      // exception: the server saw nothing, and waiting longer would only lose coverage.
      const polled = events[events.length - 1];
      return {
        outcome: outcome.kind,
        failureKind: problem?.kind ?? null,
        durationMs,
        pages: received(pages).length,
        bytes: bytesOf(received(pages)),
        evses: polled?.type === 'FeedPolled' ? polled.evses : 0,
        changed: polled?.type === 'FeedPolled' ? polled.changed : 0,
        events,
        nextDelayMs: delayAfter(state),
      };
    },

    resumeDelayMs() {
      if (state.lastPolledAt === null) return 0;
      const endedAt = state.lastPolledAt + state.lastPollDurationMs;
      return Math.max(0, endedAt + delayAfter(state) - deps.clock.now());
    },

    snapshot: () => state,
  };
};
