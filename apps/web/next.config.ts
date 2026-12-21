import { join } from 'node:path';
import type { NextConfig } from 'next';

const config: NextConfig = {
  output: 'standalone', // a self-contained server for the container image
  outputFileTracingRoot: join(import.meta.dirname, '../..'), // the monorepo root
  poweredByHeader: false,
  reactStrictMode: true,
};
export default config;
