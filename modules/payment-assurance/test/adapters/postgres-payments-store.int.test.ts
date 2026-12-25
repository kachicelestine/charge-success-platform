import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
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

it('a database total past the safe integers is an error, not a rounded number', async () => {
  const row = (id: string, release: string) =>
    pg.db.query(
      `INSERT INTO payments.findings (finding_id, charger_id, payment_ref, kind, status, currency,
         placed_at, refund_minor, release_minor, revision, snapshot)
       VALUES ($1, 'CP-BIG', $1, 'StaleHold', 'Open', 'GBP', '2026-03-02T08:00:00Z', 0, $2::bigint, 1,
         '{"evidence": {"paymentEventIds": ["e"]}}')`,
      [id, release],
    );
  await row('big-1', '9007199254740991');
  await row('big-2', '2');
  await expect(
    store.counts({ from: '2026-03-01T00:00:00Z', to: '2026-03-03T00:00:00Z', chargerId: 'CP-BIG' }),
  ).rejects.toThrow(RangeError);
});
