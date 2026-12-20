import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll } from 'vitest';
import { CHARGING_MIGRATIONS, CHARGING_SCHEMA } from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresChargingStore } from '../../src/adapters/outbound/postgres/postgres-charging-store.ts';
import { DEFAULT_POLICIES } from '../../src/domain/policies.ts';
import { chargingStoreContract } from './charging-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let store: PostgresChargingStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: CHARGING_SCHEMA, migrations: CHARGING_MIGRATIONS }]);
  store = new PostgresChargingStore(pg.db, DEFAULT_POLICIES.success.version);
});
afterAll(async () => pg?.stop());

chargingStoreContract('postgres', () => ({
  store,
  outboxCount: async (id) => {
    const { rows } = await pg.db.query<{ n: number }>(
      'SELECT count(*) AS n FROM charging.outbox WHERE key = $1',
      [id],
    );
    return rows[0]?.n ?? 0;
  },
}));
