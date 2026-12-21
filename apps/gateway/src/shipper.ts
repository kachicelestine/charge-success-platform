import type { EventProducer, Logger, MetricsRegistry } from '@csp/platform';
import type { Wal } from './wal/wal.ts';

/**
 * Ships acknowledged WAL entries to `ocpp.frames.v1` (key = chargerId) and commits the WAL
 * position only after Kafka acknowledges (acks=all, idempotent producer). Kafka being down only
 * grows the WAL backlog; it never touches the charging path. At-least-once: a crash between the
 * send and the commit re-sends a batch, and ocpp-ingestion drops replays by connection `seq`.
 */
export const startShipper = (opts: {
  readonly wal: Wal;
  readonly producer: () => Promise<EventProducer>;
  readonly topic: string;
  readonly log: Logger;
  readonly metrics: MetricsRegistry;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}) => {
  const shipped = opts.metrics.counter('mirror_shipped_total', 'Mirror records acknowledged by Kafka');
  const failures = opts.metrics.counter('mirror_ship_failures_total', 'Failed Kafka sends (retried)');
  let running = true;
  let producer: EventProducer | null = null;
  let healthy = false;

  const loop = (async () => {
    let pos = opts.wal.position();
    let backoff = 100;
    while (running) {
      try {
        producer ??= await opts.producer();
        const { entries, next } = await opts.wal.read(pos, {
          maxEntries: opts.maxEntries ?? 2_000,
          maxBytes: opts.maxBytes ?? 1024 * 1024,
        });
        if (entries.length === 0) {
          if (next.segment !== pos.segment) await opts.wal.commit(next);
          pos = next;
          await opts.wal.waitForData(200);
          continue;
        }
        await producer.send(entries.map((e) => ({ topic: opts.topic, key: e.key, value: e.value })));
        await opts.wal.commit(next);
        pos = next;
        shipped.inc({}, entries.length);
        healthy = true;
        backoff = 100;
      } catch (e) {
        healthy = false;
        failures.inc();
        opts.log.warn({ err: e, backoffMs: backoff }, 'mirror shipping failed; frames stay in the WAL');
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 5_000);
      }
    }
  })();

  return {
    healthy: () => healthy,
    /** Stops after the current batch; anything unshipped stays in the WAL for the next boot. */
    async close() {
      running = false;
      await loop;
      await producer?.close();
    },
  };
};
