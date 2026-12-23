/** Public API of the open-data-ingestion bounded context. */

export { createDatexFeedSource, type DatexFeedSource } from './adapters/outbound/datex-feed-source.ts';
export { routeByFormat } from './adapters/outbound/feed-source-router.ts';
export {
  createFileFeedLog,
  FeedLogCorrupted,
  FeedLogWriterStopped,
  type FileFeedLogOptions,
} from './adapters/outbound/file-feed-log.ts';
export {
  createFilePublishCheckpoint,
  PublishCheckpointCorrupted,
} from './adapters/outbound/file-publish-checkpoint.ts';
export { createFileRawArchive, sha256Hex } from './adapters/outbound/file-raw-archive.ts';
export {
  createHttpFeedSource,
  DEFAULT_HTTP_OPTIONS,
  type HttpFeedSource,
  type HttpFeedSourceOptions,
} from './adapters/outbound/http-feed-source.ts';
export { InMemoryFeedLog, InMemoryRawArchive } from './adapters/outbound/in-memory-archive.ts';
export {
  InMemoryObservationPublisher,
  InMemoryPublishCheckpoint,
} from './adapters/outbound/in-memory-relay.ts';
export {
  createKafkaObservationPublisher,
  type KafkaObservationPublisherDeps,
  STATUS_OBSERVATIONS_TOPIC,
  toStatusObservation,
} from './adapters/outbound/status-observations.ts';
export {
  createFeedPoller,
  type FeedPoller,
  type FeedPollerDeps,
  type PollSummary,
  type RestoreSummary,
} from './application/commands/poll-feed.ts';
export {
  createObservationRelay,
  type ObservationRelay,
  type RelayDeps,
  type RelaySummary,
} from './application/commands/relay-observations.ts';
export type { ArchivedPage, FeedLog, PollRecord, RawArchive } from './application/ports/feed-archive.ts';
export type {
  FeedDefinition,
  FeedFormat,
  FeedSource,
  FetchedFeed,
  FetchFailure,
  FetchProblem,
  RawPage,
} from './application/ports/feed-source.ts';
export type {
  ObservationPublisher,
  PublishCheckpoint,
  PublishedUpTo,
} from './application/ports/observation-publisher.ts';
export {
  type FeedDataQuality,
  type PollAttempt,
  type PollCause,
  pollCause,
  summariseDataQuality,
} from './application/queries/data-quality.ts';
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
