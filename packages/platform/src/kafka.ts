import type { Logger } from './logger.ts';

/**
 * Kafka through @confluentinc/kafka-javascript (librdkafka), behind interfaces this package owns.
 * The client is loaded lazily: it is a native module whose binding exists only in the Linux
 * images, so nothing that merely imports @csp/platform (tests, the Windows host) loads it.
 */

export type OutgoingRecord = {
  readonly topic: string;
  readonly key: string;
  readonly value: string;
  readonly headers?: Readonly<Record<string, string>>;
};

export type IncomingMessage = {
  readonly topic: string;
  readonly partition: number;
  readonly offset: string;
  /** Broker/producer timestamp, epoch ms: consumers derive freshness from it. */
  readonly timestamp: number;
  readonly key: string | null;
  readonly value: string;
  readonly headers: Readonly<Record<string, string>>;
};

export interface EventProducer {
  /** Resolves once every record is acknowledged by all in-sync replicas (acks=all, idempotent). */
  send(records: readonly OutgoingRecord[]): Promise<void>;
  close(): Promise<void>;
}

export interface BatchConsumer {
  close(): Promise<void>;
  readonly connected: () => boolean;
}

export type TopicSpec = {
  readonly topic: string;
  readonly partitions: number;
  readonly replicationFactor: number;
  readonly config?: Readonly<Record<string, string>>;
};

export interface KafkaClient {
  producer(opts?: { readonly lingerMs?: number }): Promise<EventProducer>;
  /**
   * At-least-once batch consumer. Offsets are committed only after `handle` resolves; a throw
   * leaves the batch uncommitted, so it is redelivered (handlers are idempotent by design).
   */
  consume(opts: {
    readonly groupId: string;
    readonly topics: readonly string[];
    readonly maxBatch?: number;
    readonly partitionsConcurrently?: number;
    /**
     * The topics are keyed alike and partition N of each must go to the same consumer, so one
     * consumer owns a key on every topic (the range assignor). Needs equal partition counts.
     */
    readonly copartitioned?: boolean;
    readonly handle: (messages: readonly IncomingMessage[]) => Promise<void>;
    readonly onError?: (e: unknown) => void;
  }): Promise<BatchConsumer>;
  ensureTopics(specs: readonly TopicSpec[]): Promise<string[]>;
  /** The topic's partition count, or null if the topic doesn't exist. */
  partitionCount(topic: string): Promise<number | null>;
  /**
   * The topic's id (KIP-516), which changes when the topic is deleted and created again; null if
   * the topic doesn't exist, '' if the broker reports no id.
   */
  topicId(topic: string): Promise<string | null>;
}

const text = (b: Buffer | string | null | undefined): string | null =>
  b === null || b === undefined ? null : typeof b === 'string' ? b : b.toString('utf8');

const headersOf = (h: Record<string, unknown> | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) {
    const first = Array.isArray(v) ? v[0] : v;
    const s = text(first as Buffer | string | null | undefined);
    if (s !== null) out[k] = s;
  }
  return out;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What the broker's metadata says about one topic, as far as visibility goes. */
export type TopicMetadata = {
  readonly name: string;
  readonly partitions: readonly { readonly partitionErrorCode: number; readonly leader: number }[];
};

/**
 * The specs' topics the broker doesn't fully show yet: not listed, or listed without every
 * partition, or with a partition that has no leader or reports an error.
 */
export const pendingTopics = (
  specs: readonly TopicSpec[],
  listed: ReadonlySet<string>,
  metadata: readonly TopicMetadata[],
): string[] =>
  specs
    .filter((s) => {
      if (!listed.has(s.topic)) return true;
      const parts = metadata.find((m) => m.name === s.topic)?.partitions ?? [];
      return parts.length !== s.partitions || parts.some((p) => p.leader < 0 || p.partitionErrorCode !== 0);
    })
    .map((s) => s.topic);

/**
 * A broker acknowledges CreateTopics before its metadata shows every new topic, so a caller that
 * reads them straight away can find them missing. Polls until `pending` returns nothing, and throws
 * naming the topics still missing once `timeoutMs` has passed, the polls' own time included:
 * `pending` is given the time left, to bound each request it makes.
 */
export const waitForTopics = async (
  pending: (remainingMs: () => number) => Promise<readonly string[]>,
  opts: {
    readonly timeoutMs?: number;
    readonly intervalMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly now?: () => number;
  } = {},
): Promise<void> => {
  const { timeoutMs = 30_000, intervalMs = 250, sleep: wait = sleep, now = Date.now } = opts;
  const deadline = now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - now());
  for (;;) {
    const left = await pending(remainingMs);
    if (left.length === 0) return;
    if (now() >= deadline)
      throw new Error(`topics created but not visible after ${timeoutMs} ms: ${left.join(', ')}`);
    await wait(Math.min(intervalMs, deadline - now()));
  }
};

export const connectKafka = async (opts: {
  readonly brokers: readonly string[];
  readonly clientId: string;
  readonly log: Logger;
}): Promise<KafkaClient> => {
  const mod = await import('@confluentinc/kafka-javascript');
  const { Kafka, CompressionTypes, logLevel, PartitionAssigners } = mod.default.KafkaJS;
  // librdkafka's own log lines go through pino too, so every line a container prints is JSON.
  const kafkaLog = opts.log.child({ component: 'kafka' });
  const logger = {
    info: (message: string, extra?: object) => kafkaLog.info(extra ?? {}, message),
    warn: (message: string, extra?: object) => kafkaLog.warn(extra ?? {}, message),
    error: (message: string, extra?: object) => kafkaLog.error(extra ?? {}, message),
    debug: (message: string, extra?: object) => kafkaLog.debug(extra ?? {}, message),
    namespace: () => logger,
    setLogLevel: () => {},
  };
  const kafka = new Kafka({
    kafkaJS: { brokers: [...opts.brokers], clientId: opts.clientId, logLevel: logLevel.WARN, logger },
  });

  return {
    async producer(p = {}) {
      const producer = kafka.producer({
        kafkaJS: { idempotent: true, acks: -1, compression: CompressionTypes.LZ4 },
        'linger.ms': p.lingerMs ?? 5,
      });
      try {
        await producer.connect();
      } catch (e) {
        // Don't leave a client reconnecting in the background when the caller will retry anyway.
        await producer.disconnect().catch(() => undefined);
        throw e;
      }
      return {
        async send(records) {
          const byTopic = new Map<
            string,
            { key: string; value: string; headers?: Record<string, string> }[]
          >();
          for (const r of records) {
            const list = byTopic.get(r.topic) ?? [];
            list.push(
              r.headers
                ? { key: r.key, value: r.value, headers: { ...r.headers } }
                : { key: r.key, value: r.value },
            );
            byTopic.set(r.topic, list);
          }
          await producer.sendBatch({
            topicMessages: [...byTopic].map(([topic, messages]) => ({ topic, messages })),
          });
        },
        close: () => producer.disconnect(),
      };
    },

    async consume(c) {
      let connected = false;
      const consumer = kafka.consumer({
        kafkaJS: {
          groupId: c.groupId,
          fromBeginning: true,
          autoCommit: false,
          ...(c.copartitioned ? { partitionAssigners: [PartitionAssigners.range] } : {}),
        },
        'js.consumer.max.batch.size': c.maxBatch ?? 500,
      });
      await consumer.connect();
      await consumer.subscribe({ topics: [...c.topics] });
      connected = true;
      await consumer.run({
        eachBatchAutoResolve: false,
        partitionsConsumedConcurrently: c.partitionsConcurrently ?? 1,
        eachBatch: async ({ batch, resolveOffset, isRunning, isStale }) => {
          if (!isRunning() || isStale() || batch.messages.length === 0) return;
          const messages: IncomingMessage[] = [];
          for (const m of batch.messages) {
            const value = text(m.value);
            if (value === null) continue; // tombstones carry no facts for these topics
            messages.push({
              topic: batch.topic,
              partition: batch.partition,
              offset: m.offset,
              timestamp: Number(m.timestamp),
              key: text(m.key),
              value,
              headers: headersOf(m.headers as Record<string, unknown> | undefined),
            });
          }
          try {
            await c.handle(messages);
          } catch (e) {
            c.onError?.(e);
            await sleep(1_000); // back off before the redelivery the throw triggers
            throw e;
          }
          const last = batch.messages[batch.messages.length - 1];
          if (!last) return;
          resolveOffset(last.offset);
          await consumer.commitOffsets([
            { topic: batch.topic, partition: batch.partition, offset: (BigInt(last.offset) + 1n).toString() },
          ]);
        },
      });
      return {
        connected: () => connected,
        close: async () => {
          connected = false;
          await consumer.disconnect();
        },
      };
    },

    async ensureTopics(specs) {
      const admin = kafka.admin();
      await admin.connect();
      try {
        const existing = new Set(await admin.listTopics());
        const missing = specs.filter((s) => !existing.has(s.topic));
        if (missing.length > 0) {
          await admin.createTopics({
            topics: missing.map((s) => ({
              topic: s.topic,
              numPartitions: s.partitions,
              replicationFactor: s.replicationFactor,
              configEntries: Object.entries(s.config ?? {}).map(([name, value]) => ({ name, value })),
            })),
          });
          // Callers read the new topics next (the pipeline checks their partition counts).
          await waitForTopics(async (remainingMs) => {
            const listed = new Set(await admin.listTopics({ timeout: remainingMs() }));
            const named = missing.filter((s) => listed.has(s.topic)).map((s) => s.topic);
            const metadata =
              named.length === 0
                ? []
                : await admin.fetchTopicMetadata({ topics: named, timeout: remainingMs() }).catch(() => []);
            return pendingTopics(missing, listed, metadata);
          });
          opts.log.info({ topics: missing.map((s) => s.topic) }, 'topics created');
        }
        return missing.map((s) => s.topic);
      } finally {
        await admin.disconnect();
      }
    },

    async partitionCount(topic) {
      const admin = kafka.admin();
      await admin.connect();
      try {
        if (!(await admin.listTopics()).includes(topic)) return null;
        const [meta] = await admin.fetchTopicMetadata({ topics: [topic] });
        return meta?.partitions.length ?? null;
      } finally {
        await admin.disconnect();
      }
    },

    async topicId(topic) {
      const admin = kafka.admin();
      await admin.connect();
      try {
        if (!(await admin.listTopics()).includes(topic)) return null;
        const [meta] = await admin.fetchTopicMetadata({ topics: [topic] });
        // The client's types name the field base64str; at runtime (1.11.1) it is base64.
        const id = meta?.topicId as { base64?: string; base64str?: string } | undefined;
        const value = id?.base64 ?? id?.base64str ?? '';
        if (value === '')
          opts.log.warn({ topic }, 'the broker reported no topic id; a recreated topic will go unnoticed');
        return value;
      } finally {
        await admin.disconnect();
      }
    },
  };
};
