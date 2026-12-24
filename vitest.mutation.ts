// Mutation testing (Stryker): the unit tests, with the per-test timeout lifted. A test may count a
// mutant as killed only by failing an assertion. Stryker's own timeout, measured against the dry
// run on the same machine, still catches a mutant that loops. With the usual 10 s limit, a heavy
// property test on a slow, busy machine failed on time alone and counted unharmed mutants as killed.
import { defineConfig } from 'vitest/config';
import { base } from './vitest.shared.ts';

export default defineConfig({
  test: {
    ...base,
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'test/**/*.int.test.ts'],
    maxWorkers: 3,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
