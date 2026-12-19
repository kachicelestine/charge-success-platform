import type { Database } from '@csp/platform';
import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll } from 'vitest';
import { INGESTION_MIGRATIONS, INGESTION_SCHEMA } from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresIngestionStore } from '../../src/adapters/outbound/postgres/postgres-ingestion-store.ts';
import { ingestionStoreContract } from './ingestion-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let db: Database;
let store: PostgresIngestionStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: INGESTION_SCHEMA, migrations: INGESTION_MIGRATIONS }]);
  db = pg.db;
  store = new PostgresIngestionStore(db);
});
afterAll(async () => pg?.stop());

const count = async (sql: string, id: string) => {
  const { rows } = await db.query<{ n: number }>(sql, [id]);
  return rows[0]?.n ?? 0;
};

ingestionStoreContract('postgres', () => ({
  uow: store,
  outboxCount: (id) => count('SELECT count(*) AS n FROM ingestion.outbox WHERE key = $1', id),
  evidenceCount: (id) => count('SELECT count(*) AS n FROM ingestion.frames WHERE charger_id = $1', id),
}));
