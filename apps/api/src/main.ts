/** Composition root of the query API: config → Postgres read models → query use cases → Fastify. */
import { healthQueries, PostgresHealthStore } from '@csp/charger-health';
import { chargingQueries, DEFAULT_POLICIES, PostgresChargingStore } from '@csp/charging-sessions';
import { neviQueries, US_NEVI_680_116_V1 } from '@csp/compliance';
import { DEFAULT_ATTRIBUTION_POLICY, diagnosisQueries, PostgresDiagnosisStore } from '@csp/diagnostics';
import { PAYMENT_POLICY_V1, PostgresPaymentsStore, paymentQueries } from '@csp/payment-assurance';
import { createDatabase, createLogger, onShutdown, readConfig } from '@csp/platform';
import { buildApi } from './app.ts';

const log = createLogger('api');
const cfg = readConfig((e) => ({
  port: e.int('PORT', 8080),
  databaseUrl: e.str('DATABASE_URL'),
  corsOrigins: e.list('CORS_ORIGINS', 'http://localhost:10030'),
  defaultFrom: e.str('DEFAULT_FROM', '2026-03-02'),
  defaultTo: e.str('DEFAULT_TO', '2026-03-16'),
}));

const db = createDatabase({
  url: cfg.databaseUrl,
  applicationName: 'csp-api',
  max: 8,
  statementTimeoutMs: 5_000,
});
const health = healthQueries(new PostgresHealthStore(db));
const diagnosis = diagnosisQueries(new PostgresDiagnosisStore(db));
const app = await buildApi({
  charging: chargingQueries(new PostgresChargingStore(db, DEFAULT_POLICIES.success.version)),
  health,
  diagnosis,
  nevi: neviQueries({ ports: health, failures: diagnosis }),
  payments: paymentQueries(new PostgresPaymentsStore(db, PAYMENT_POLICY_V1)),
  ready: async () => {
    try {
      await db.query('SELECT 1 FROM charging.attempts LIMIT 1');
      return true;
    } catch {
      return false; // schema not migrated yet: the pipeline owns migrations
    }
  },
  defaultRange: { from: cfg.defaultFrom, to: cfg.defaultTo },
  policies: {
    success: DEFAULT_POLICIES.success.version,
    firstAttempt: DEFAULT_POLICIES.firstAttempt.version,
    attribution: DEFAULT_ATTRIBUTION_POLICY.version,
    nevi: US_NEVI_680_116_V1.version,
    payments: PAYMENT_POLICY_V1.version,
  },
  corsOrigins: cfg.corsOrigins,
  logger: true,
});
await app.listen({ port: cfg.port, host: '0.0.0.0' });
log.info({ port: cfg.port }, 'api listening');

onShutdown(log, [
  { name: 'http', close: () => app.close() },
  { name: 'database', close: () => db.close() },
]);
