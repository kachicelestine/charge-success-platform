// One test configuration for every workspace package. Each package runs
// `vitest run --config ../../vitest.shared.ts` from its own folder, so Turborepo
// can cache and skip packages that did not change.
// Integration tests (`*.int.test.ts`, real Postgres/Kafka via Testcontainers) use
// vitest.integration.ts instead: a config file, not an env var, so it works under cmd.exe too.
import { defineConfig } from 'vitest/config';

export const base = {
  root: process.cwd(),
  // Two cores, four threads: leave one thread for Docker and the editor.
  pool: 'threads' as const,
  passWithNoTests: true,
  reporters: ['default'],
};

export default defineConfig({
  test: {
    ...base,
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'test/**/*.int.test.ts'],
    maxWorkers: 3,
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});
