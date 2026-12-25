// Mutation testing of the payment-assurance domain: holds in money, matching, the four findings,
// deadlines, revisions and retention. Held to the same bar as diagnostics (design doc 0002 §7):
// a score below 80% fails the run.
//
// CI runs it in the `mutation` job. Locally: `pnpm --filter @csp/payment-assurance mutation`. The
// report lands in reports/mutation/ (ignored by git).
import { fileURLToPath } from 'node:url';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  // The unit tests without their per-test timeout, so only a failed assertion kills a mutant. The
  // sandbox is a copy of this package, so the config is named by its absolute path.
  vitest: { configFile: fileURLToPath(new URL('../../vitest.mutation.ts', import.meta.url)) },
  // facts.ts holds types and one comparator.
  mutate: ['src/domain/**/*.ts', '!src/domain/facts.ts'],
  coverageAnalysis: 'perTest',
  thresholds: { high: 90, low: 80, break: 80 },
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  concurrency: 3,
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
