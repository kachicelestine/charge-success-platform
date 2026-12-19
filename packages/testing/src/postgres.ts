import { createDatabase, type Database, type Migration, migrate } from '@csp/platform';
import { PostgreSqlContainer } from '@testcontainers/postgresql';

/**
 * The production image by default (TimescaleDB on Postgres 18), so hypertable DDL is exercised.
 * Override with CSP_TEST_PG_IMAGE (e.g. postgres:18) when the image is not pulled yet.
 */
export const TEST_PG_IMAGE = process.env['CSP_TEST_PG_IMAGE'] ?? 'timescale/timescaledb:2.32.3-pg18';

/**
 * A throwaway Postgres in RAM (tmpfs, fsync off: test data only), migrated with
 * the given bounded contexts' migrations. Kept out of the package root so unit tests that import
 * @csp/testing never load Testcontainers.
 */
export const startPostgres = async (
  contexts: readonly { readonly schema: string; readonly migrations: readonly Migration[] }[],
): Promise<{ readonly db: Database; readonly url: string; stop(): Promise<void> }> => {
  const container = await new PostgreSqlContainer(TEST_PG_IMAGE)
    .withTmpFs({ '/var/lib/postgresql': 'rw' })
    .withCommand([
      'postgres',
      '-c',
      'fsync=off',
      '-c',
      'synchronous_commit=off',
      '-c',
      'full_page_writes=off',
    ])
    .start();
  const url = container.getConnectionUri();
  const db = createDatabase({ url, applicationName: 'csp-test', max: 5 });
  for (const c of contexts) await migrate(db, c.schema, c.migrations);
  return {
    db,
    url,
    async stop() {
      await db.close();
      await container.stop();
    },
  };
};
