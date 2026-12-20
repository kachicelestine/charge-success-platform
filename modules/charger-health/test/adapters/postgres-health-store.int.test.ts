import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll } from 'vitest';
import { HEALTH_MIGRATIONS, HEALTH_SCHEMA } from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresHealthStore } from '../../src/adapters/outbound/postgres/postgres-health-store.ts';
import { healthStoreContract } from './health-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let store: PostgresHealthStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: HEALTH_SCHEMA, migrations: HEALTH_MIGRATIONS }]);
  store = new PostgresHealthStore(pg.db);
});
afterAll(async () => pg?.stop());

healthStoreContract('postgres', () => ({ store }));
