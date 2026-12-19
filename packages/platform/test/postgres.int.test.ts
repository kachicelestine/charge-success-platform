import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventProducer, OutgoingRecord } from '../src/kafka.ts';
import { createLogger } from '../src/logger.ts';
import { MetricsRegistry } from '../src/metrics.ts';
import { appendOutbox, outboxTableSql, startOutboxRelay } from '../src/outbox.ts';
import { createDatabase, type Database, migrate } from '../src/postgres.ts';

const log = createLogger('test', 'silent');
// Platform sits below @csp/testing, so it starts its own container (same image and settings).
const IMAGE = process.env['CSP_TEST_PG_IMAGE'] ?? 'timescale/timescaledb:2.32.3-pg18';
let container: StartedPostgreSqlContainer;
const pg = {} as { db: Database };

beforeAll(async () => {
  container = await new PostgreSqlContainer(IMAGE)
    .withTmpFs({ '/var/lib/postgresql': 'rw' })
    .withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off'])
    .start();
  pg.db = createDatabase({ url: container.getConnectionUri(), applicationName: 'csp-test', max: 8 });
});
afterAll(async () => {
  await pg.db?.close();
  await container?.stop();
});

describe('migrate', () => {
  it('applies once under concurrent boots and refuses an edited migration', async () => {
    const m = [
      { id: '0001_t', sql: 'CREATE TABLE mig.t (id int PRIMARY KEY)' },
      { id: '0002_outbox', sql: outboxTableSql('mig') },
    ];
    const results = await Promise.all([
      migrate(pg.db, 'mig', m),
      migrate(pg.db, 'mig', m),
      migrate(pg.db, 'mig', m),
    ]);
    expect(results.map((r) => r.applied.length).sort()).toEqual([0, 0, 2]);
    await expect(
      migrate(pg.db, 'mig', [{ id: '0001_t', sql: 'CREATE TABLE mig.t (id bigint)' }]),
    ).rejects.toThrow(/edited after it was applied/);
  });

  it('rolls back every pending migration when one fails', async () => {
    await expect(
      migrate(pg.db, 'broken', [
        { id: '0001_ok', sql: 'CREATE TABLE broken.ok (id int)' },
        { id: '0002_bad', sql: 'CREATE TABLE broken.bad (id nosuchtype)' },
      ]),
    ).rejects.toThrow();
    const { rows } = await pg.db.query<{ n: number }>(
      "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'broken'",
    );
    expect(rows[0]?.n).toBe(0);
  });
});

describe('outbox relay', () => {
  it('one leader publishes every committed row once, in order; a standby takes over', async () => {
    await migrate(pg.db, 'relay', [{ id: '0001_outbox', sql: outboxTableSql('relay') }]);
    const published: OutgoingRecord[] = [];
    const producer: EventProducer = {
      send: async (r) => void published.push(...r),
      close: async () => undefined,
    };
    const records = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => ({
        topic: 't.v1',
        key: `k${(from + i) % 3}`,
        value: String(from + i),
      }));

    await pg.db.transaction((sql) => appendOutbox(sql, 'relay', records(0, 50)));
    await pg.db
      .transaction(async (sql) => {
        await appendOutbox(sql, 'relay', records(1000, 1010));
        throw new Error('rolled back: must never be published');
      })
      .catch(() => undefined);

    const metrics = new MetricsRegistry('t');
    const a = startOutboxRelay({ db: pg.db, schema: 'relay', producer, log, metrics, idleMs: 20 });
    const b = startOutboxRelay({ db: pg.db, schema: 'relay', producer, log, metrics, idleMs: 20 });
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
    };
    await until(() => published.length >= 50);
    expect([a.isLeader(), b.isLeader()].filter(Boolean)).toHaveLength(1);

    const [leader, standby] = a.isLeader() ? [a, b] : [b, a];
    await leader.close();
    await pg.db.transaction((sql) => appendOutbox(sql, 'relay', records(50, 80)));
    await until(() => published.length >= 80);
    expect(standby.isLeader()).toBe(true);
    await standby.close();

    expect(published.map((r) => Number(r.value))).toEqual(Array.from({ length: 80 }, (_, i) => i));
    const { rows } = await pg.db.query<{ n: number }>('SELECT count(*) AS n FROM relay.outbox');
    expect(rows[0]?.n).toBe(0);
  });
});
