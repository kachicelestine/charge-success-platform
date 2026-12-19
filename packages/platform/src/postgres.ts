import { createHash } from 'node:crypto';
import pg from 'pg';
import type { Logger } from './logger.ts';

/**
 * The SQL surface module adapters program against. It is deliberately smaller than `pg`, so a
 * bounded context's Postgres adapter depends on this interface, not on the driver.
 */
export interface Sql {
  query<R extends object = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: R[]; readonly rowCount: number }>;
}

export interface Database extends Sql {
  /**
   * Runs `fn` in one READ COMMITTED transaction. Commits when `commitIf(result)` is true (default:
   * always), otherwise rolls back; always rolls back on throw.
   */
  transaction<T>(fn: (sql: Sql) => Promise<T>, commitIf?: (result: T) => boolean): Promise<T>;
  /** A dedicated connection for session-scoped state (advisory locks). Caller must release. */
  session(): Promise<{ readonly sql: Sql; release(destroy?: boolean): void }>;
  close(): Promise<void>;
}

const TIMESTAMPTZ = 1184;
const DATE = 1082;
const INT8 = 20;
const NUMERIC = 1700;

/**
 * Timestamps come back as ISO-8601 strings, dates as YYYY-MM-DD and int8/numeric as numbers: read models are DTOs of
 * strings and numbers, and every count here is far below 2^53.
 */
const types = {
  getTypeParser: ((oid: number, format?: string) => {
    if (oid === TIMESTAMPTZ) return (v: string) => new Date(v).toISOString();
    if (oid === DATE) return (v: string) => v;
    if (oid === INT8 || oid === NUMERIC) return (v: string) => Number(v);
    return pg.types.getTypeParser(oid, format as 'text');
  }) as typeof pg.types.getTypeParser,
};

const wrap = (client: pg.Pool | pg.PoolClient): Sql => ({
  async query<R extends object>(text: string, values?: readonly unknown[]) {
    const r = await client.query(text, values as unknown[] | undefined);
    return { rows: r.rows as R[], rowCount: r.rowCount ?? 0 };
  },
});

export const createDatabase = (opts: {
  readonly url: string;
  readonly applicationName: string;
  readonly max?: number;
  readonly statementTimeoutMs?: number;
}): Database => {
  const pool = new pg.Pool({
    connectionString: opts.url,
    application_name: opts.applicationName,
    // Day buckets and date-only bounds are UTC everywhere, matching the domain and the API.
    options: '-c TimeZone=UTC',
    max: opts.max ?? 10,
    statement_timeout: opts.statementTimeoutMs ?? 30_000,
    idleTimeoutMillis: 30_000,
    types,
  });
  const sql = wrap(pool);
  return {
    query: sql.query,
    async transaction<T>(fn: (sql: Sql) => Promise<T>, commitIf: (result: T) => boolean = () => true) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query(commitIf(result) ? 'COMMIT' : 'ROLLBACK');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    async session() {
      const client = await pool.connect();
      return { sql: wrap(client), release: (destroy = false) => client.release(destroy) };
    },
    close: () => pool.end(),
  };
};

// ── migrations ───────────────────────────────────────────────────────────────

/** A forward-only migration. Applied migrations are immutable: the checksum is verified on boot. */
/**
 * Waits until the database answers a query, with capped exponential backoff. Services start in any
 * order (Compose, ECS, a restarted database), so "not reachable yet" at startup is expected and is
 * retried, not crashed on. Past the deadline it throws: a database that never arrives is a real fault.
 */
export const waitForDatabase = async (
  db: Sql,
  log: Logger,
  opts: {
    readonly timeoutMs?: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> => {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + (opts.timeoutMs ?? 60_000);
  for (let attempt = 1, delay = 250; ; attempt++, delay = Math.min(delay * 2, 5_000)) {
    try {
      await db.query('SELECT 1');
      if (attempt > 1) log.info({ attempt }, 'database reachable');
      return;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (now() + delay > deadline)
        throw new Error(`database not reachable after ${attempt} attempts: ${reason}`);
      log.warn({ attempt, retryInMs: delay, reason }, 'database not reachable yet');
      await sleep(delay);
    }
  }
};

export type Migration = { readonly id: string; readonly sql: string };

const IDENT = /^[a-z_][a-z0-9_]*$/;
export const assertIdentifier = (name: string): string => {
  if (!IDENT.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`);
  return name;
};

const checksum = (sql: string) => createHash('sha256').update(sql).digest('hex');

/**
 * Applies a bounded context's migrations to its own schema. Safe with many replicas booting at
 * once: a transaction-scoped advisory lock per schema serialises them. All pending migrations and
 * their bookkeeping rows apply in one transaction, so a failed boot leaves the schema untouched.
 */
export const migrate = async (
  db: Database,
  schema: string,
  migrations: readonly Migration[],
  log?: Logger,
): Promise<{ applied: string[] }> => {
  assertIdentifier(schema);
  const applied: string[] = [];
  await db.transaction(async (sql) => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`csp:migrate:${schema}`]);
    await sql.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await sql.query(
      `CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (
         id text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const { rows } = await sql.query<{ id: string; checksum: string }>(
      `SELECT id, checksum FROM ${schema}.schema_migrations`,
    );
    const done = new Map(rows.map((r) => [r.id, r.checksum]));
    for (const m of migrations) {
      const sum = checksum(m.sql);
      const prior = done.get(m.id);
      if (prior !== undefined) {
        if (prior !== sum) throw new Error(`Migration ${schema}/${m.id} was edited after it was applied`);
        continue;
      }
      await sql.query(m.sql);
      await sql.query(`INSERT INTO ${schema}.schema_migrations (id, checksum) VALUES ($1, $2)`, [m.id, sum]);
      applied.push(m.id);
      log?.info({ schema, migration: m.id }, 'migration applied');
    }
  });
  return { applied };
};
