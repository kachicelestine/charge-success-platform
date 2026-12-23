import { createContractValidator } from '@csp/event-contracts';
import type { Database, Sql } from '@csp/platform';
import type { Instant } from '@csp/shared-kernel';
import { startPostgres } from '@csp/testing/postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStatusObservationsBatchHandler } from '../../src/adapters/inbound/status-observations-batch-handler.ts';
import { InMemoryStatusTimeStore } from '../../src/adapters/outbound/in-memory-status-time-store.ts';
import { HEALTH_MIGRATIONS, HEALTH_SCHEMA } from '../../src/adapters/outbound/postgres/migrations.ts';
import { PostgresStatusTimeStore } from '../../src/adapters/outbound/postgres/postgres-status-time-store.ts';
import { applyStatusObservations } from '../../src/application/commands/apply-status-observations.ts';
import type { StatusTimeUnitOfWork } from '../../src/application/ports/status-time-store.ts';
import { statusTimeQueries } from '../../src/application/queries/status-time.ts';
import { STATUS_TIME_POLICY_V1 } from '../../src/domain/feed-timeline.ts';
import { feedMessages, type ScriptedPoll } from '../status-support.ts';
import { statusTimeStoreContract } from './status-time-store.contract.ts';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let store: PostgresStatusTimeStore;

beforeAll(async () => {
  pg = await startPostgres([{ schema: HEALTH_SCHEMA, migrations: HEALTH_MIGRATIONS }]);
  store = new PostgresStatusTimeStore(pg.db);
});
afterAll(async () => pg?.stop());

statusTimeStoreContract('postgres', () => ({ store }));

const contracts = createContractValidator();
const feed = (uow: StatusTimeUnitOfWork, messages: { key: string; value: string }[]) =>
  createStatusObservationsBatchHandler({
    apply: applyStatusObservations({ uow, policy: STATUS_TIME_POLICY_V1 }),
    contracts,
  })(messages);

/** The database, except that `between` runs once, right after the read of a timeline returns. */
const pausedAfterTimelineRead = (db: Database, between: () => Promise<unknown>): Database => {
  let pending = true;
  const pause = (sql: Sql): Sql => ({
    async query(text, values) {
      const r = await sql.query(text, values);
      if (pending && text.includes('FROM health.feed_timeline WHERE')) {
        pending = false;
        await between();
      }
      return r as never;
    },
  });
  return { ...db, transaction: (fn, commitIf) => db.transaction((sql) => fn(pause(sql)), commitIf) };
};

describe('PostgresStatusTimeStore reads', () => {
  it('reads a timeline and its segments from one snapshot, while a writer commits in between', async () => {
    const id = 'snapshot-1';
    const available = { key: 'a', status: 'AVAILABLE', kw: 150 } as const;
    const polls: ScriptedPoll[] = [
      { gapMin: 5, outcome: 'Complete', seen: [available] },
      { gapMin: 10, outcome: 'Complete', seen: [available] },
      // The writer's poll: the status changes, which closes the Available segment.
      { gapMin: 10, outcome: 'Complete', seen: [{ ...available, status: 'CHARGING' }] },
    ];
    const before = feedMessages(id, polls.slice(0, 2));
    const all = feedMessages(id, polls);
    await feed(store, before);
    const snapshot = new InMemoryStatusTimeStore();
    await feed(snapshot, before);

    const window = { from: 0 as Instant, to: Date.parse('2100-01-01T00:00:00Z') as Instant };
    const reader = new PostgresStatusTimeStore(
      pausedAfterTimelineRead(pg.db, () => feed(store, all.slice(before.length))),
    );
    const got = await statusTimeQueries(reader).statusTime(id, window);
    // Under READ COMMITTED the open Available segment and the closed one would both be counted.
    expect(got).toEqual(await statusTimeQueries(snapshot).statusTime(id, window));
    expect(got?.summary.observedMs).toEqual({ Available: 10 * 60_000 });

    const after = new InMemoryStatusTimeStore();
    await feed(after, all);
    expect(await statusTimeQueries(store).statusTime(id, window)).toEqual(
      await statusTimeQueries(after).statusTime(id, window),
    );
  });
});
