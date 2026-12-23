/**
 * Composition root of the pipeline deployable (ADR 0002, modular monolith): one process hosting
 * three bounded contexts' consumers and two outbox relays. Each context keeps its own schema,
 * consumer group and outbox; they meet only through the published `*.v1` topics.
 *
 *   ocpp.frames.v1 ─▶ ocpp-ingestion ─outbox▶ charger-events.v1 ─┬▶ charging-sessions ─outbox▶ attempts.v1, sessions.v1
 *                                                               └▶ charger-health (read models only)
 *   status-observations.v1 (open-data collector) ──────────────────▶ charger-health (status time)
 */
import {
  applyHealthEvents,
  applyStatusObservations,
  createHealthBatchHandler,
  createStatusObservationsBatchHandler,
  HEALTH_MIGRATIONS,
  HEALTH_SCHEMA,
  PostgresHealthStore,
  PostgresStatusTimeStore,
  STATUS_TIME_POLICY_V1,
} from '@csp/charger-health';
import {
  applyChargerEvents,
  CHARGING_MIGRATIONS,
  CHARGING_SCHEMA,
  createChargerEventsBatchHandler,
  DEFAULT_POLICIES,
  PostgresChargingStore,
} from '@csp/charging-sessions';
import { createContractValidator, TOPICS, type Topic } from '@csp/event-contracts';
import {
  createFramesBatchHandler,
  DEFAULT_INGESTION_POLICY,
  hmacTokenHasher,
  INGESTION_MIGRATIONS,
  INGESTION_SCHEMA,
  type IngestionObserver,
  ingestFrames,
  PostgresIngestionStore,
} from '@csp/ocpp-ingestion';
import {
  type BatchConsumer,
  connectKafka,
  createDatabase,
  createLogger,
  type IncomingMessage,
  MetricsRegistry,
  migrate,
  onShutdown,
  startOpsServer,
  startOutboxRelay,
  trackEventLoopDelay,
  waitForDatabase,
} from '@csp/platform';
import { loadConfig } from './config.ts';

const log = createLogger('pipeline');
const cfg = loadConfig();
const metrics = new MetricsRegistry('csp_pipeline');
trackEventLoopDelay(metrics);
const contracts = createContractValidator();
let ready = false;
const ops = startOpsServer({ port: cfg.opsPort, metrics, ready: () => ready });

// ── storage: each bounded context migrates its own schema ──────────────────────
const db = createDatabase({ url: cfg.databaseUrl, applicationName: 'csp-pipeline', max: 12 });
await waitForDatabase(db, log);
for (const [schema, migrations] of [
  [INGESTION_SCHEMA, INGESTION_MIGRATIONS],
  [CHARGING_SCHEMA, CHARGING_MIGRATIONS],
  [HEALTH_SCHEMA, HEALTH_MIGRATIONS],
] as const) {
  const { applied } = await migrate(db, schema, migrations, log);
  if (applied.length > 0) log.info({ schema, applied }, 'schema migrated');
}

// ── messaging ───────────────────────────────────────────────────────────────
const kafka = await connectKafka({ brokers: cfg.kafkaBrokers, clientId: 'csp-pipeline', log });
await kafka.ensureTopics(
  (Object.keys(TOPICS) as Topic[]).map((topic) => ({
    topic,
    partitions: cfg.partitions,
    replicationFactor: cfg.replicationFactor,
    config: { 'retention.ms': String(30 * 24 * 3_600_000), 'min.insync.replicas': '1' },
  })),
);
const producer = await kafka.producer();

// ── use cases wired to adapters (plain constructor injection) ────────────────
const notes = metrics.counter('ingestion_notes_total', 'Data-quality notes from ingestion, by type');
const observer: IngestionObserver = {
  observe: (_chargerId, ns) => {
    for (const n of ns) notes.inc({ type: n.type });
  },
};
const invalid = metrics.counter('invalid_messages_total', 'Messages that failed their contract, by topic');
const ingestion = new PostgresIngestionStore(db);
const charging = new PostgresChargingStore(db, DEFAULT_POLICIES.success.version);
const health = new PostgresHealthStore(db);
const statusTime = new PostgresStatusTimeStore(db);
const statusGaps = metrics.counter(
  'status_observation_gaps_total',
  "Jumps in a feed's status-observations.v1 sequence: facts charger-health never saw, by feed",
);
const statusHandler = createStatusObservationsBatchHandler({
  apply: applyStatusObservations({ uow: statusTime, policy: STATUS_TIME_POLICY_V1 }),
  contracts,
  onInvalid: (reason) => {
    invalid.inc({ topic: 'status-observations.v1' });
    log.warn({ reason }, 'invalid status-observations.v1 record');
  },
});

const handlers = {
  ingestion: createFramesBatchHandler({
    ingest: ingestFrames({
      uow: ingestion,
      tokens: hmacTokenHasher(cfg.tokenPepper),
      observer,
      policy: DEFAULT_INGESTION_POLICY,
    }),
    contracts,
    onInvalid: (reason) => {
      invalid.inc({ topic: 'ocpp.frames.v1' });
      log.warn({ reason }, 'invalid ocpp.frames.v1 record');
    },
  }),
  charging: createChargerEventsBatchHandler({
    apply: applyChargerEvents({ uow: charging, policies: DEFAULT_POLICIES }),
    contracts,
    onInvalid: () => invalid.inc({ topic: 'charger-events.v1' }),
  }),
  health: createHealthBatchHandler({ apply: applyHealthEvents({ uow: health }), contracts }),
  statusTime: async (messages: readonly { readonly key: string | null; readonly value: string }[]) => {
    const summary = await statusHandler(messages);
    for (const g of summary.gaps) {
      statusGaps.inc({ feed: g.feedId }, g.gaps);
      log.warn(g, 'status-observations.v1 skipped facts: status time after the gap may be wrong');
    }
    return summary;
  },
};

const lagMs = metrics.histogram(
  'consumer_lag_ms',
  'Now minus record timestamp at processing time',
  [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000],
);
const batchMs = metrics.histogram(
  'batch_ms',
  'Batch handling time',
  [5, 10, 25, 50, 100, 250, 500, 1_000, 5_000],
);
const errors = metrics.counter('batch_errors_total', 'Batches that threw (redelivered), by group');

const consume = (
  groupId: string,
  topic: Topic,
  handle: (m: { key: string | null; value: string }[]) => Promise<unknown>,
) =>
  kafka.consume({
    groupId,
    topics: [topic],
    maxBatch: cfg.maxBatch,
    handle: async (messages: readonly IncomingMessage[]) => {
      const started = performance.now();
      const now = Date.now();
      for (const m of messages) lagMs.observe(now - m.timestamp, { group: groupId });
      await handle(messages.map((m) => ({ key: m.key, value: m.value })));
      batchMs.observe(performance.now() - started, { group: groupId });
    },
    onError: (e) => {
      errors.inc({ group: groupId });
      log.error({ err: e, groupId }, 'batch failed; it will be redelivered');
    },
  });

const consumers: BatchConsumer[] = [
  await consume('csp-ocpp-ingestion', 'ocpp.frames.v1', handlers.ingestion),
  await consume('csp-charging-sessions', 'charger-events.v1', handlers.charging),
  await consume('csp-charger-health', 'charger-events.v1', handlers.health),
  await consume('csp-charger-health-status-time', 'status-observations.v1', handlers.statusTime),
];
const relays = [
  startOutboxRelay({ db, schema: INGESTION_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: CHARGING_SCHEMA, producer, log, metrics }),
];
ready = true;
log.info({ consumers: consumers.length, relays: relays.length }, 'pipeline running');

onShutdown(log, [
  { name: 'consumers', close: async () => void (await Promise.all(consumers.map((c) => c.close()))) },
  { name: 'relays', close: async () => void (await Promise.all(relays.map((r) => r.close()))) },
  { name: 'producer', close: () => producer.close() },
  { name: 'database', close: () => db.close() },
  { name: 'ops', close: () => new Promise<void>((r) => ops.close(() => r())) },
]);
