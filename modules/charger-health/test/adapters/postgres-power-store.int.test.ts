import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll } from 'vitest';
import { HEALTH_MIGRATIONS, HEALTH_SCHEMA } from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresPowerStore } from '../../src/adapters/outbound/postgres/postgres-power-store.ts';
import { powerStoreContract } from './power-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let store: PostgresPowerStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: HEALTH_SCHEMA, migrations: HEALTH_MIGRATIONS }]);
  store = new PostgresPowerStore(pg.db);
});
afterAll(async () => pg?.stop());

powerStoreContract('postgres', () => ({
  store,
  outbox: async (id) => {
    const { rows } = await pg.db.query<{ topic: string; payload: unknown }>(
      'SELECT topic, payload FROM health.outbox WHERE key = $1 ORDER BY id',
      [id],
    );
    return rows.map((r) => ({
      topic: r.topic,
      value: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
    }));
  },
}));
