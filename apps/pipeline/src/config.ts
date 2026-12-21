import { readConfig } from '@csp/platform';

export const loadConfig = (env: NodeJS.ProcessEnv = process.env) =>
  readConfig(
    (e) => ({
      opsPort: e.int('OPS_PORT', 9466),
      databaseUrl: e.str('DATABASE_URL'),
      kafkaBrokers: e.list('KAFKA_BROKERS'),
      partitions: e.int('KAFKA_PARTITIONS', 6),
      replicationFactor: e.int('KAFKA_REPLICATION_FACTOR', 1),
      tokenPepper: e.secret('TOKEN_PEPPER', 16),
      maxBatch: e.int('CONSUMER_MAX_BATCH', 500),
    }),
    env,
  );
