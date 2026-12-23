import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll } from 'vitest';
import {
  DIAGNOSTICS_MIGRATIONS,
  DIAGNOSTICS_SCHEMA,
} from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresDiagnosisStore } from '../../src/adapters/outbound/postgres/postgres-diagnosis-store.ts';
import { diagnosisStoreContract } from './diagnosis-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let store: PostgresDiagnosisStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: DIAGNOSTICS_SCHEMA, migrations: DIAGNOSTICS_MIGRATIONS }]);
  store = new PostgresDiagnosisStore(pg.db);
});
afterAll(async () => pg?.stop());

diagnosisStoreContract('postgres', () => ({
  store,
  outboxCount: async (id) => {
    const { rows } = await pg.db.query<{ n: number }>(
      'SELECT count(*) AS n FROM diagnostics.outbox WHERE key = $1',
      [id],
    );
    return rows[0]?.n ?? 0;
  },
}));
