import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll } from 'vitest';
import { PAYMENTS_MIGRATIONS, PAYMENTS_SCHEMA } from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresPaymentsStore } from '../../src/adapters/outbound/postgres/postgres-payments-store.ts';
import { P } from '../support.ts';
import { paymentsStoreContract } from './payments-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let store: PostgresPaymentsStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: PAYMENTS_SCHEMA, migrations: PAYMENTS_MIGRATIONS }]);
  store = new PostgresPaymentsStore(pg.db, P);
});
afterAll(async () => pg?.stop());

paymentsStoreContract('postgres', () => ({
  store,
  outboxCount: async (id) => {
    const { rows } = await pg.db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM payments.outbox WHERE key = $1',
      [id],
    );
    return rows[0]?.n ?? 0;
  },
  age: async (id, ms) => {
    await pg.db.query(
      `UPDATE payments.station_payments SET updated_at = updated_at - make_interval(secs => $2::double precision / 1000)
       WHERE charger_id = $1`,
      [id, ms],
    );
  },
}));
