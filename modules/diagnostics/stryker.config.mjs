// Mutation testing of the diagnostics domain: the attribution rules, the window, classification
// timing, reclassification and retention. The M2 exit criterion is a score of at least 80% (design
// doc 0002 §7, criterion 5), so a lower score fails the run.
//
// CI runs it in the `mutation` job. Locally: `pnpm --filter @csp/diagnostics mutation`. It is slow on
// two cores; the report lands in reports/mutation/ (ignored by git).
import { fileURLToPath } from 'node:url';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  // The unit tests without their per-test timeout, so only a failed assertion kills a mutant. The
  // sandbox is a copy of this package, so the config is named by its absolute path.
  vitest: { configFile: fileURLToPath(new URL('../../vitest.mutation.ts', import.meta.url)) },
  // supply.ts holds types only.
  mutate: ['src/domain/**/*.ts', '!src/domain/supply.ts'],
  coverageAnalysis: 'perTest',
  thresholds: { high: 90, low: 80, break: 80 },
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  concurrency: 3,
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
