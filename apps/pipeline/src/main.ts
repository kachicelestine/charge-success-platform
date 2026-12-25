/**
 * Composition root of the pipeline deployable (ADR 0002, modular monolith): one process hosting
 * five bounded contexts' consumers and five outbox relays. Each context keeps its own schema,
 * consumer group and outbox; they meet only through the published `*.v1` topics.
 *
 *   ocpp.frames.v1 ─▶ ocpp-ingestion ─outbox▶ charger-events.v1 ─┬▶ charging-sessions ─outbox▶ attempts.v1, sessions.v1
 *                                                               ├▶ charger-health: uptime (read models only)
 *                                                               ├▶ charger-health: power ─outbox▶ signals.v1
 *                 charger-events.v1 + attempts.v1 + signals.v1 ─┴▶ diagnostics ─outbox▶ failures.v1
 *   payment-events.v1 (payment feed) + attempts.v1 + sessions.v1 ──▶ payment-assurance ─outbox▶ payment-findings.v1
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
  assurePayments,
  createPaymentAttemptsHandler,
  createPaymentEventsHandler,
  createPaymentSessionsHandler,
  PAYMENT_POLICY_V1,
  PAYMENTS_MIGRATIONS,
  PAYMENTS_SCHEMA,
  PostgresPaymentsStore,
  tickQuietStations,
} from '@csp/payment-assurance';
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
  [PAYMENTS_SCHEMA, PAYMENTS_MIGRATIONS],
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
// diagnostics and payment-assurance each own a station on all of their input topics (ADR 0020,
// ADR 0022, ADR 0015): the partitions must line up, or the range assignor gives one station's
// topics to different consumers.
const requireCopartitioned = async (context: string, topics: readonly Topic[]) => {
  const counts = await Promise.all(topics.map((t) => kafka.partitionCount(t)));
  if (new Set(counts).size !== 1)
    throw new Error(
      `${context} needs equal partition counts on its inputs: ${topics.map((t, i) => `${t} has ${counts[i]}`).join(', ')}`,
    );
};
await requireCopartitioned('diagnostics', ['charger-events.v1', 'attempts.v1', 'signals.v1']);
await requireCopartitioned('payment-assurance', ['payment-events.v1', 'attempts.v1', 'sessions.v1']);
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
const payments = new PostgresPaymentsStore(db, PAYMENT_POLICY_V1);
const assurance = { uow: payments, policy: PAYMENT_POLICY_V1 };
const assure = assurePayments(assurance);
const uncounted = metrics.counter(
  'payment_facts_uncounted_total',
  "Payment facts payment-assurance couldn't apply, by reason: late (before the prune horizon or for a retired hold) or refused (a full hold)",
);
/** A payment-assurance handler whose late and refused facts are counted and logged, never silent. */
const counted =
  (
    topic: Topic,
    handle: (m: { key: string | null; value: string }[]) => Promise<{ late: number; refused: number }>,
  ) =>
  async (m: { key: string | null; value: string }[]) => {
    const r = await handle(m);
    if (r.late > 0) uncounted.inc({ reason: 'late' }, r.late);
    if (r.refused > 0) uncounted.inc({ reason: 'refused' }, r.refused);
    if (r.late + r.refused > 0)
      log.warn({ topic, late: r.late, refused: r.refused }, 'payment facts not applied');
  };
const paymentInvalid = (topic: Topic) => (reason: string) => {
  invalid.inc({ topic });
  log.warn({ reason }, `${topic} record payment-assurance cannot use`);
};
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
  paymentFacts: counted(
    'payment-events.v1',
    createPaymentEventsHandler({ apply: assure, contracts, onInvalid: paymentInvalid('payment-events.v1') }),
  ),
  paymentAttempts: counted(
    'attempts.v1',
    createPaymentAttemptsHandler({ apply: assure, contracts, onInvalid: paymentInvalid('attempts.v1') }),
  ),
  paymentSessions: counted(
    'sessions.v1',
    createPaymentSessionsHandler({ apply: assure, contracts, onInvalid: paymentInvalid('sessions.v1') }),
  ),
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
  // One group on all three topics, so a station's payments, attempts and sessions reach one writer
  // (ADR 0015).
  await consume('csp-payment-assurance', {
    'payment-events.v1': handlers.paymentFacts,
    'attempts.v1': handlers.paymentAttempts,
    'sessions.v1': handlers.paymentSessions,
  }),
];
const relays = [
  startOutboxRelay({ db, schema: INGESTION_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: CHARGING_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: HEALTH_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: DIAGNOSTICS_SCHEMA, producer, log, metrics }),
  startOutboxRelay({ db, schema: PAYMENTS_SCHEMA, producer, log, metrics }),
];

// A station whose last driver has left sends nothing more, so its holds would never fall due: tick
// the quiet ones on a timer (payment-assurance spec §8). One run at a time; a run that loses a race
// with the consumer for a station leaves it to the next run. Shutdown waits for a run in flight.
const TICK_EVERY_MS = 60_000;
const tickQuiet = tickQuietStations(assurance);
let tickRun: Promise<void> | null = null;
const ticker = setInterval(() => {
  if (tickRun) return;
  tickRun = tickQuiet()
    .then((r) => {
      if (!r.ok)
        log.info({ chargerId: r.error.chargerId }, 'payment tick raced a consumer; next run retries');
    })
    .catch((e: unknown) => log.error({ err: e }, 'payment tick failed; next run retries'))
    .finally(() => {
      tickRun = null;
    });
}, TICK_EVERY_MS);
ready = true;
log.info({ consumers: consumers.length, relays: relays.length }, 'pipeline running');

onShutdown(log, [
  {
    name: 'payment ticks',
    close: async () => {
      clearInterval(ticker);
      await tickRun;
    },
  },
  { name: 'consumers', close: async () => void (await Promise.all(consumers.map((c) => c.close()))) },
  { name: 'relays', close: async () => void (await Promise.all(relays.map((r) => r.close()))) },
  { name: 'producer', close: () => producer.close() },
  { name: 'database', close: () => db.close() },
  { name: 'ops', close: () => new Promise<void>((r) => ops.close(() => r())) },
]);
