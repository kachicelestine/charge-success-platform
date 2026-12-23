import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll } from 'vitest';
import { HEALTH_MIGRATIONS, HEALTH_SCHEMA } from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresStatusTimeStore } from '../../src/adapters/outbound/postgres/postgres-status-time-store.ts';
import { statusTimeStoreContract } from './status-time-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let store: PostgresStatusTimeStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: HEALTH_SCHEMA, migrations: HEALTH_MIGRATIONS }]);
  store = new PostgresStatusTimeStore(pg.db);
});
afterAll(async () => pg?.stop());

statusTimeStoreContract('postgres', () => ({ store }));
