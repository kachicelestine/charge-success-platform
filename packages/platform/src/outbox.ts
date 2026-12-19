import type { EventProducer, OutgoingRecord } from './kafka.ts';
import type { Logger } from './logger.ts';
import type { MetricsRegistry } from './metrics.ts';
import { assertIdentifier, type Database, type Sql } from './postgres.ts';

/** The DDL every bounded context's outbox shares. Include it in the context's migrations. */
export const outboxTableSql = (schema: string) => `
  CREATE TABLE ${assertIdentifier(schema)}.outbox (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    topic      text        NOT NULL,
    key        text        NOT NULL,
    payload    text        NOT NULL,
    headers    jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  );`;

/** Appends records inside the caller's transaction: they publish if and only if it commits. */
export const appendOutbox = async (sql: Sql, schema: string, records: readonly OutgoingRecord[]) => {
  if (records.length === 0) return;
  await sql.query(
    `INSERT INTO ${assertIdentifier(schema)}.outbox (topic, key, payload, headers)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::jsonb[])`,
    [
      records.map((r) => r.topic),
      records.map((r) => r.key),
      records.map((r) => r.value),
      records.map((r) => JSON.stringify(r.headers ?? {})),
    ],
  );
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Relays one schema's outbox to Kafka. Exactly one replica is the leader at a time (a
 * session-scoped advisory lock), so rows go out in id order and per-key order survives any
 * number of replicas. Delivery is at-least-once: a crash between the produce and the delete
 * re-sends rows, and every consumer deduplicates on the per-charger sequence number.
 *
 * Rows of one key are always committed in order, because a key (a charger) has a single writer:
 * the Kafka partition owner, fenced by optimistic concurrency.
 */
export const startOutboxRelay = (opts: {
  readonly db: Database;
  readonly schema: string;
  readonly producer: EventProducer;
  readonly log: Logger;
  readonly metrics: MetricsRegistry;
  readonly batchSize?: number;
  readonly idleMs?: number;
}) => {
  const schema = assertIdentifier(opts.schema);
  const batchSize = opts.batchSize ?? 500;
  const idleMs = opts.idleMs ?? 100;
  const relayed = opts.metrics.counter('outbox_relayed_total', 'Outbox rows published to Kafka');
  const leader = opts.metrics.gauge('outbox_leader', '1 while this replica holds the relay lock');
  const age = opts.metrics.gauge('outbox_oldest_age_seconds', 'Age of the oldest unpublished row');
  let running = true;
  let isLeader = false;

  const lead = async (sql: Sql) => {
    while (running) {
      const { rows } = await sql.query<{
        id: number;
        topic: string;
        key: string;
        payload: string;
        headers: Record<string, string>;
        age: number;
      }>(
        `SELECT id, topic, key, payload, headers, extract(epoch FROM now() - created_at)::float8 AS age
           FROM ${schema}.outbox ORDER BY id LIMIT $1`,
        [batchSize],
      );
      age.set(rows[0]?.age ?? 0, { schema });
      if (rows.length === 0) {
        await sleep(idleMs);
        continue;
      }
      await opts.producer.send(
        rows.map((r) => ({ topic: r.topic, key: r.key, value: r.payload, headers: r.headers })),
      );
      await sql.query(`DELETE FROM ${schema}.outbox WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
      for (const r of rows) relayed.inc({ schema, topic: r.topic });
    }
  };

  const loop = (async () => {
    while (running) {
      let session: Awaited<ReturnType<Database['session']>> | null = null;
      try {
        session = await opts.db.session();
        const { rows } = await session.sql.query<{ ok: boolean }>(
          'SELECT pg_try_advisory_lock(hashtext($1)) AS ok',
          [`csp:outbox:${schema}`],
        );
        isLeader = rows[0]?.ok === true;
        leader.set(isLeader ? 1 : 0, { schema });
        if (!isLeader) {
          session.release();
          session = null;
          await sleep(2_000);
          continue;
        }
        opts.log.info({ schema }, 'outbox relay leader');
        await lead(session.sql);
        await session.sql.query('SELECT pg_advisory_unlock(hashtext($1))', [`csp:outbox:${schema}`]);
        session.release();
        session = null;
      } catch (e) {
        opts.log.error({ schema, err: e }, 'outbox relay failed; retrying');
        session?.release(true); // destroy: drops the lock with the connection
        session = null;
        isLeader = false;
        leader.set(0, { schema });
        await sleep(1_000);
      }
    }
  })();

  return {
    isLeader: () => isLeader,
    async close() {
      running = false;
      await loop;
    },
  };
};
