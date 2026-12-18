// Integration tests: real containers, one file at a time (containers are the bottleneck on 2 cores).
import { defineConfig } from 'vitest/config';
import { base } from './vitest.shared.ts';

export default defineConfig({
  test: {
    ...base,
    include: ['test/**/*.int.test.ts'],
    exclude: ['**/node_modules/**'],
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
