/** Public API of the open-data-ingestion bounded context. */

export {
  createFileFeedLog,
  FeedLogCorrupted,
  FeedLogWriterStopped,
  type FileFeedLogOptions,
} from './adapters/outbound/file-feed-log.ts';
export { createFileRawArchive, sha256Hex } from './adapters/outbound/file-raw-archive.ts';
export {
  createHttpFeedSource,
  DEFAULT_HTTP_OPTIONS,
  type HttpFeedSource,
  type HttpFeedSourceOptions,
} from './adapters/outbound/http-feed-source.ts';
export { InMemoryFeedLog, InMemoryRawArchive } from './adapters/outbound/in-memory-archive.ts';
export {
  createFeedPoller,
  type FeedPoller,
  type FeedPollerDeps,
  type PollSummary,
  type RestoreSummary,
} from './application/commands/poll-feed.ts';
export type { ArchivedPage, FeedLog, PollRecord, RawArchive } from './application/ports/feed-archive.ts';
export type {
  FeedDefinition,
  FeedSource,
  FetchedFeed,
  FetchFailure,
  FetchProblem,
  RawPage,
} from './application/ports/feed-source.ts';
export { type FeedSummary, RAPID_KW, summariseFeed } from './application/queries/feed-summary.ts';
export {
  type AccessHours,
  type DataQualityIssue,
  DEFAULT_FEED_POLICY,
  decide,
  type EvseDescription,
  type EvseKey,
  type EvseReport,
  emptyFeedSnapshot,
  evolve,
  evseKeyOf,
  type FeedEvent,
  FeedId,
  type FeedPolicy,
  type FeedSnapshot,
  type Freshness,
  type Poll,
  type PollContent,
  type PollOutcome,
  replayFeed,
} from './domain/feed-snapshot.ts';
export { DEFAULT_POLL_SCHEDULE, nextPollDelayMs, type PollSchedulePolicy } from './domain/poll-schedule.ts';
export {
  describeStatus,
  type OcpiStatus,
  type PublishedStatus,
  toPublishedStatus,
} from './domain/published-status.ts';
