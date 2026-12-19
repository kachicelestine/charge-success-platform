/** Driver plumbing for composition roots and module adapters. No business rules live here. */
export { ConfigError, type EnvReader, readConfig } from './config.ts';
export { startOpsServer } from './http.ts';
export {
  type BatchConsumer,
  connectKafka,
  type EventProducer,
  type IncomingMessage,
  type KafkaClient,
  type OutgoingRecord,
  type TopicSpec,
} from './kafka.ts';
export { createLogger, type Logger } from './logger.ts';
export { LATENCY_MS_BUCKETS, MetricsRegistry, trackEventLoopDelay } from './metrics.ts';
export { appendOutbox, outboxTableSql, startOutboxRelay } from './outbox.ts';
export {
  assertIdentifier,
  createDatabase,
  type Database,
  type Migration,
  migrate,
  type Sql,
  waitForDatabase,
} from './postgres.ts';
export { onShutdown } from './shutdown.ts';
