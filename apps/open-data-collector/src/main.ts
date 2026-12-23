/**
 * Composition root of the open-data collector: polls real public charging data (UK operators' OCPI
 * Locations feeds and EU national access points' DATEX II AFIR publications), keeps every raw body
 * as evidence, and appends the facts of each poll to a local log.
 * State is rebuilt from that log at start-up, so a restart loses nothing it acknowledged.
 * With KAFKA_BROKERS set, the facts are then published as status-observations.v1, relayed from the
 * log: a broker that is down delays publishing, never collection.
 */
import { TOPIC_RETENTION_MS } from '@csp/event-contracts';
import {
  createDatexFeedSource,
  createFeedPoller,
  createFileFeedLog,
  createFilePublishCheckpoint,
  createFileRawArchive,
  createHttpFeedSource,
  createKafkaObservationPublisher,
  createObservationRelay,
  type FeedDefinition,
  FeedLogWriterStopped,
  type FeedPoller,
  nextPollDelayMs,
  type PollSummary,
  routeByFormat,
  STATUS_OBSERVATIONS_TOPIC,
  summariseFeed,
} from '@csp/open-data-ingestion';
import {
  connectKafka,
  createLogger,
  type EventProducer,
  type KafkaClient,
  MetricsRegistry,
  onShutdown,
  startOpsServer,
  trackEventLoopDelay,
} from '@csp/platform';
import { Instant, type Rng, unwrap } from '@csp/shared-kernel';
import { loadCatalogue, loadConfig } from './config.ts';
import { createRelayRunner, type RelayRunner } from './publishing.ts';
import { after } from './timer.ts';

const log = createLogger('open-data-collector');
const cfg = loadConfig();
const feeds = loadCatalogue(cfg.catalogues, cfg.only);

const metrics = new MetricsRegistry('csp_open_data');
trackEventLoopDelay(metrics);
const polls = metrics.counter('polls_total', 'Polls by feed and outcome (Complete, Partial, Failed)');
const failures = metrics.counter('poll_failures_total', 'Failed or partial polls by feed and kind');
const facts = metrics.counter('facts_total', 'Facts recorded, by feed and type');
const issues = metrics.counter('data_quality_issues_total', 'Data-quality issues found, by feed and kind');
const bytes = metrics.counter('bytes_total', 'Response bytes read, by feed');
const duration = metrics.histogram(
  'poll_duration_ms',
  'Time to read every page of a feed',
  [250, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 120_000, 300_000],
);
const evses = metrics.gauge('evses', 'EVSEs in the feed, by published status');
const rapid = metrics.gauge('rapid_evses', 'EVSEs rated 50 kW or more');
const lastPoll = metrics.gauge('last_poll_timestamp_seconds', 'When the feed was last polled');
const medianAge = metrics.gauge('median_status_age_minutes', "Median age of the feed's own EVSE timestamps");
const tornTails = metrics.counter('log_torn_tails_total', 'Half-written log lines cut off at start-up');
const publishedFacts = metrics.counter('published_facts_total', 'Facts published as status-observations.v1');
const publishFailures = metrics.counter('publish_failures_total', 'Failed publishes (retried from the log)');
const unpublished = metrics.gauge('unpublished_facts', 'Facts in the log not yet published');

const clock = { now: (): Instant => unwrap(Instant.ofEpochMs(Date.now())) };
const rng: Rng = {
  next: () => Math.random(),
  int: (min, max) => min + Math.floor(Math.random() * (max - min + 1)),
};
const source = routeByFormat({
  OcpiLocations: createHttpFeedSource(),
  DatexAfir: createDatexFeedSource(),
});
const archive = createFileRawArchive(cfg.dataDir);
const feedLog = createFileFeedLog(cfg.dataDir, {
  onTornTail: (file, dropped) => {
    tornTails.inc();
    log.warn({ file, dropped }, 'cut off a half-written log line left by a crash');
  },
});

// ── publishing: the poll log is the outbox ───────────────────────────────────
// Each is tried again from scratch on the next publish if it fails.
let kafka: Promise<KafkaClient> | null = null;
const kafkaOnce = (): Promise<KafkaClient> => {
  kafka ??= connectKafka({ brokers: cfg.kafkaBrokers, clientId: 'csp-open-data-collector', log }).catch(
    (e: unknown) => {
      kafka = null;
      throw e;
    },
  );
  return kafka;
};
let producer: Promise<EventProducer> | null = null;
const producerOnce = (): Promise<EventProducer> => {
  producer ??= kafkaOnce()
    .then((k) => k.producer())
    .catch((e: unknown) => {
      producer = null;
      throw e;
    });
  return producer;
};
const topicSpec = {
  topic: STATUS_OBSERVATIONS_TOPIC,
  partitions: cfg.kafkaPartitions,
  replicationFactor: cfg.kafkaReplicationFactor,
  // The same settings the pipeline uses, whichever of the two creates it.
  config: {
    'retention.ms': String(TOPIC_RETENTION_MS[STATUS_OBSERVATIONS_TOPIC]),
    'min.insync.replicas': '1',
  },
};
const publisher = createKafkaObservationPublisher({
  producer: producerOnce,
  // A reset broker has no topic: create it here, so publishing never waits for the pipeline.
  topicId: async () => {
    const k = await kafkaOnce();
    const id = await k.topicId(STATUS_OBSERVATIONS_TOPIC);
    if (id !== null) return id;
    await k.ensureTopics([topicSpec]);
    return (await k.topicId(STATUS_OBSERVATIONS_TOPIC)) ?? '';
  },
});
const checkpoint = createFilePublishCheckpoint(cfg.dataDir);
const runners = new Map<FeedDefinition, RelayRunner>();

const pollers = new Map<FeedDefinition, FeedPoller>();
const timers = new Set<() => void>();
const inFlight = new Set<Promise<void>>();
let restored = false;
let stopping = false;

const record = (feed: FeedDefinition, poller: FeedPoller, s: PollSummary): void => {
  const labels = { feed: feed.id };
  polls.inc({ ...labels, outcome: s.outcome });
  if (s.failureKind) failures.inc({ ...labels, kind: s.failureKind });
  bytes.inc(labels, s.bytes);
  duration.observe(s.durationMs, labels);
  for (const e of s.events) {
    facts.inc({ ...labels, type: e.type });
    if (e.type === 'DataQualityIssueFound') issues.inc({ ...labels, kind: e.issue.kind });
    if (e.type === 'FeedPolled' && e.freshness?.medianAgeMinutes != null)
      medianAge.set(e.freshness.medianAgeMinutes, labels);
  }
  const summary = summariseFeed(poller.snapshot());
  // Rebuilt from every feed each time, so a status that disappears from a feed drops to nothing.
  evses.values.clear();
  for (const [p, pl] of pollers)
    for (const [status, n] of Object.entries(summariseFeed(pl.snapshot()).byStatus))
      evses.set(n, { feed: p.id, status });
  rapid.set(summary.rapid, labels);
  if (summary.lastPolledAt !== null) lastPoll.set(summary.lastPolledAt / 1000, labels);
};

const startRelay = (feed: FeedDefinition, poller: FeedPoller): RelayRunner => {
  const labels = { feed: feed.id };
  const relay = createObservationRelay({
    feedId: feed.id,
    log: feedLog,
    publisher,
    checkpoint,
    committedSeq: () => poller.snapshot().seq,
    onDestinationChanged: (stale, destination) =>
      log.warn(
        { feed: feed.id, stale, destination },
        'the topic is not the one the checkpoint was written for; publishing the whole log again',
      ),
  });
  const lag = (): void => {
    const done = relay.publishedSeq();
    if (done !== null) unpublished.set(Math.max(0, poller.snapshot().seq - done), labels);
  };
  return createRelayRunner({
    relay,
    onPublished: (r) => {
      if (r.published > 0) {
        publishedFacts.inc(labels, r.published);
        log.debug({ feed: feed.id, ...r }, 'published');
      }
      lag();
    },
    onFailure: (e, retryInMs) => {
      publishFailures.inc(labels);
      lag();
      log.warn(
        { feed: feed.id, err: e, retryInSeconds: Math.round(retryInMs / 1000) },
        'publish failed; the facts wait in the log',
      );
    },
  });
};

const schedule = (feed: FeedDefinition, delayMs: number, run: () => Promise<void>): void => {
  if (stopping) return;
  // `after`, not setTimeout: a Retry-After longer than ~24.8 days must not fire at once.
  const cancel = after(delayMs, () => {
    timers.delete(cancel);
    const p = run().finally(() => inFlight.delete(p));
    inFlight.add(p);
  });
  timers.add(cancel);
  log.debug({ feed: feed.id, inSeconds: Math.round(delayMs / 1000) }, 'next poll scheduled');
};

const loop =
  (feed: FeedDefinition, poller: FeedPoller, storageFailures = 0) =>
  async (): Promise<void> => {
    try {
      const s = await poller.pollOnce();
      record(feed, poller, s);
      log.info(
        {
          feed: feed.id,
          outcome: s.outcome,
          failure: s.failureKind,
          ms: s.durationMs,
          pages: s.pages,
          evses: s.evses,
          changed: s.changed,
          nextInSeconds: Math.round(s.nextDelayMs / 1000),
        },
        'polled',
      );
      runners.get(feed)?.forward(s.events);
      schedule(feed, s.nextDelayMs, loop(feed, poller));
    } catch (e) {
      if (e instanceof FeedLogWriterStopped) {
        // The log couldn't be put back after a failed append. Restarting repairs it (start-up cuts
        // off the half-written line); Compose restarts the collector.
        log.error({ feed: feed.id, err: e }, 'the poll log needs repair; exiting so start-up can repair it');
        process.exit(1);
      }
      // The archive or the log failed (disk full, permissions). Nothing was recorded, so try again later.
      log.error({ feed: feed.id, err: e }, 'could not record the poll; state unchanged');
      const delay = nextPollDelayMs(feed.intervalSeconds * 1000, storageFailures + 1, null, rng.next());
      schedule(feed, delay, loop(feed, poller, storageFailures + 1));
    }
  };

const ops = startOpsServer({ port: cfg.opsPort, metrics, ready: () => restored && !stopping });

for (const feed of feeds) {
  const poller = createFeedPoller({ feed, source, archive, log: feedLog, clock, rng });
  try {
    const r = await poller.restore();
    log.info({ feed: feed.id, ...r }, 'restored from log');
  } catch (e) {
    // A damaged log is evidence to inspect, not to skip past or overwrite: stop before polling.
    log.error({ feed: feed.id, err: e }, 'cannot rebuild state from the log; not starting');
    process.exit(1);
  }
  pollers.set(feed, poller);
  if (cfg.kafkaBrokers.length > 0) {
    const runner = startRelay(feed, poller);
    runners.set(feed, runner);
    runner.catchUp();
  }
}
restored = true;
for (const [feed, poller] of pollers) {
  // A restart keeps the schedule the log implies (interval, backoff, Retry-After) and doesn't
  // poll every feed at once.
  schedule(
    feed,
    poller.resumeDelayMs() +
      Math.floor(rng.next() * Math.min(cfg.startSpreadMs, feed.intervalSeconds * 1000)),
    loop(feed, poller),
  );
}
log.info(
  {
    feeds: feeds.map((f) => f.id),
    dataDir: cfg.dataDir,
    publishing: cfg.kafkaBrokers.length > 0 ? STATUS_OBSERVATIONS_TOPIC : 'off (KAFKA_BROKERS is empty)',
  },
  'collector started',
);

onShutdown(log, [
  {
    name: 'stop polling',
    close: async () => {
      stopping = true;
      for (const cancel of timers) cancel();
      // An unfinished poll is safe to abandon: nothing is recorded until its log line is written.
      await Promise.race([Promise.allSettled([...inFlight]), new Promise((r) => setTimeout(r, 20_000))]);
    },
  },
  {
    name: 'stop publishing',
    close: async () => {
      // Whatever isn't published yet stays in the log and is caught up after the next start. Bounded,
      // so polling (20 s) and this fit the 30 s grace period even if a producer is still connecting
      // to a broker that is down (that takes about 90 s to fail).
      const drain = async (): Promise<void> => {
        await Promise.allSettled([...runners.values()].map((r) => r.close()));
        const p = await producer?.catch(() => null);
        await p?.close();
      };
      await Promise.race([drain(), new Promise((r) => setTimeout(r, 5_000))]);
    },
  },
  { name: 'ops', close: () => new Promise<void>((r) => ops.close(() => r())) },
]);
