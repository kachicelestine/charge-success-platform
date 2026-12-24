/**
 * Composition root of the pipeline deployable (ADR 0002, modular monolith): one process hosting
 * four bounded contexts' consumers and four outbox relays. Each context keeps its own schema,
 * consumer group and outbox; they meet only through the published `*.v1` topics.
 *
 *   ocpp.frames.v1 ─▶ ocpp-ingestion ─outbox▶ charger-events.v1 ─┬▶ charging-sessions ─outbox▶ attempts.v1, sessions.v1
 *                                                               ├▶ charger-health: uptime (read models only)
 *                                                               ├▶ charger-health: power ─outbox▶ signals.v1
 *                 charger-events.v1 + attempts.v1 + signals.v1 ─┴▶ diagnostics ─outbox▶ failures.v1
 *   status-observations.v1 (open-data collector) ──────────────────▶ charger-health (status time)
 */
import {
  applyHealthEvents,
  applyPowerEvents,
  applyStatusObservations,
  createHealthBatchHandler,
  createPowerBatchHandler,
  createStatusObservationsBatchHandler,
  HEALTH_MIGRATIONS,
  HEALTH_SCHEMA,
  POWER_POLICY_V1,
  PostgresHealthStore,
  PostgresPowerStore,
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
import {
  createDiagnosisAttemptsHandler,
  createDiagnosisChargerEventsHandler,
  createDiagnosisSignalsHandler,
  DEFAULT_ATTRIBUTION_POLICY,
  DIAGNOSTICS_MIGRATIONS,
  DIAGNOSTICS_SCHEMA,
  diagnose,
  PostgresDiagnosisStore,
} from '@csp/diagnostics';
import { createContractValidator, TOPIC_RETENTION_MS, TOPICS, type Topic } from '@csp/event-contracts';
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
  [DIAGNOSTICS_SCHEMA, DIAGNOSTICS_MIGRATIONS],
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
    config: { 'retention.ms': String(TOPIC_RETENTION_MS[topic]), 'min.insync.replicas': '1' },
  })),
);
// diagnostics owns a station on all three of its input topics (ADR 0020, ADR 0022): their
// partitions must line up, or the range assignor gives one station's topics to different consumers.
const DIAGNOSTICS_INPUTS = ['charger-events.v1', 'attempts.v1', 'signals.v1'] as const;
const inputPartitions = await Promise.all(DIAGNOSTICS_INPUTS.map((t) => kafka.partitionCount(t)));
if (new Set(inputPartitions).size !== 1)
  throw new Error(
    `diagnostics needs equal partition counts on its inputs: ${DIAGNOSTICS_INPUTS.map((t, i) => `${t} has ${inputPartitions[i]}`).join(', ')}`,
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
const power = new PostgresPowerStore(db);
const statusTime = new PostgresStatusTimeStore(db);
const diagnostics = new PostgresDiagnosisStore(db);
const diagnosis = diagnose({ uow: diagnostics, policy: DEFAULT_ATTRIBUTION_POLICY });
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
  // Reported as each feed commits, so a later feed's failure can't swallow it.
  onGaps: (feedId, gaps) => {
    statusGaps.inc({ feed: feedId }, gaps);
    log.warn(
      { feedId, gaps },
      'status-observations.v1 skipped facts: status time after the gap may be wrong',
    );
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
  power: createPowerBatchHandler({
    apply: applyPowerEvents({ uow: power, policy: POWER_POLICY_V1 }),
    contracts,
    onInvalid: () => invalid.inc({ topic: 'charger-events.v1' }),
  }),
  statusTime: statusHandler,
  diagnosisEvidence: createDiagnosisChargerEventsHandler({
    apply: diagnosis,
    contracts,
    onInvalid: () => invalid.inc({ topic: 'charger-events.v1' }),
  }),
  diagnosisSignals: createDiagnosisSignalsHandler({
    apply: diagnosis,
    contracts,
    onInvalid: (reason) => {
      invalid.inc({ topic: 'signals.v1' });
      log.warn({ reason }, 'signals.v1 record diagnostics cannot use');
    },
  }),
  diagnosisAttempts: createDiagnosisAttemptsHandler({
    apply: diagnosis,
    contracts,
    onInvalid: (reason) => {
      invalid.inc({ topic: 'attempts.v1' });
      log.warn({ reason }, 'attempts.v1 record diagnostics cannot use');
    },
  }),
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

type Handle = (m: { key: string | null; value: string }[]) => Promise<unknown>;
/** One consumer group; each batch is one topic-partition, handled by that topic's handler. */
const consume = (groupId: string, byTopic: Partial<Record<Topic, Handle>>) =>
  kafka.consume({
    groupId,
    topics: Object.keys(byTopic),
    copartitioned: Object.keys(byTopic).length > 1,
    maxBatch: cfg.maxBatch,
    handle: async (messages: readonly IncomingMessage[]) => {
      const started = performance.now();
      const now = Date.now();
      for (const m of messages) lagMs.observe(now - m.timestamp, { group: groupId });
      const topic = messages[0]?.topic as Topic | undefined;
      const handle = topic === undefined ? undefined : byTopic[topic];
      if (handle) await handle(messages.map((m) => ({ key: m.key, value: m.value })));
      batchMs.observe(performance.now() - started, { group: groupId });
    },
    onError: (e) => {
      errors.inc({ group: groupId });
      log.error({ err: e, groupId }, 'batch failed; it will be redelivered');
    },
  });

const consumers: BatchConsumer[] = [
  await consume('csp-ocpp-ingestion', { 'ocpp.frames.v1': handlers.ingestion }),
  await consume('csp-charging-sessions', { 'charger-events.v1': handlers.charging }),
  await consume('csp-charger-health', { 'charger-events.v1': handlers.health }),
  await consume('csp-charger-health-power', { 'charger-events.v1': handlers.power }),
  await consume('csp-charger-health-status-time', { 'status-observations.v1': handlers.statusTime }),
  // One group on all three topics, so a station's evidence, attempts and supply verdicts reach one
  // writer (ADR 0020, ADR 0022).
  await consume('csp-diagnostics', {
    'charger-events.v1': handlers.diagnosisEvidence,
    'attempts.v1': handlers.diagnosisAttempts,
    'signals.v1': handlers.diagnosisSignals,
  }),
];
const relays = [
  startOutboxRelay({ db, schema: INGESTION_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: CHARGING_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: HEALTH_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: DIAGNOSTICS_SCHEMA, producer, log, metrics }),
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
