import { type ChargerId, ok } from '@csp/shared-kernel';
import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DIAGNOSTICS_MIGRATIONS,
  DIAGNOSTICS_SCHEMA,
} from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresDiagnosisStore } from '../../src/adapters/outbound/postgres/postgres-diagnosis-store.ts';
import { diagnose } from '../../src/application/commands/diagnose.ts';
import { ATTRIBUTION_POLICY_V2 } from '../../src/domain/attribution-policy.ts';
import { diagnosisStoreContract, withSupplies } from './diagnosis-store.contract.ts';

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

describe('Postgres diagnosis store: rows saved before diagnostics read signals.v1', () => {
  it('loads with no verdicts applied or held, no case waiting, and diagnoses on from there', async () => {
    const id = 'CP-PG-V1' as ChargerId;
    const current = withSupplies(id);
    // The same state as attribution/v1 wrote it: no supply fields anywhere.
    const { version: _, lastSupplySeq: _l, supplies: _s, ...rest } = current;
    const old = { ...rest, cases: rest.cases.map(({ awaitingSupply: _a, ...c }) => c) };
    await pg.db.query(
      'INSERT INTO diagnostics.station_diagnosis (charger_id, version, state) VALUES ($1, 3, $2)',
      [id, JSON.stringify(old)],
    );
    const loaded = await store.run(async (tx) => ok(await tx.loadDiagnosis(id)));
    expect(loaded).toEqual(
      ok({
        ...current,
        version: 3,
        lastSupplySeq: 0,
        supplies: [],
        cases: current.cases.map((c) => ({ ...c, awaitingSupply: [] })),
      }),
    );
    const r = await diagnose({ uow: store, policy: ATTRIBUTION_POLICY_V2 })({
      chargerId: id,
      inputs: [{ kind: 'Supply', seq: 1, supply: null }],
    });
    expect(r).toEqual(ok({ emitted: 0 }));
    expect(await store.run(async (tx) => ok((await tx.loadDiagnosis(id))?.lastSupplySeq))).toEqual(ok(1));
  });
});
