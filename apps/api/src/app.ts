import type { HealthQueries } from '@csp/charger-health';
import type { ChargingQueries } from '@csp/charging-sessions';
import type { NeviQueries } from '@csp/compliance';
import type { DiagnosisQueries, FailureView } from '@csp/diagnostics';
import type { FindingFilter, PaymentQueries } from '@csp/payment-assurance';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import * as s from './schemas.ts';

export type ApiDeps = {
  readonly charging: ChargingQueries;
  readonly health: HealthQueries;
  readonly diagnosis: DiagnosisQueries;
  readonly nevi: NeviQueries;
  readonly payments: PaymentQueries;
  readonly ready: () => Promise<boolean>;
  readonly defaultRange: { readonly from: string; readonly to: string };
  readonly policies: Readonly<Record<string, string>>;
  readonly corsOrigins: readonly string[];
  readonly logger?: boolean;
};

const NOTICE = 'Simulated data. No real operator, charger or driver is represented.';
const DAY_MS = 86_400_000;
const MAX_DAYS = 400;

type Range = { from: string; to: string };
/** UTC days → the instant range the charging read model buckets by. */
const instants = (r: Range) => ({ from: `${r.from}T00:00:00.000Z`, to: `${r.to}T00:00:00.000Z` });
const days = (r: Range) => ({ fromDay: r.from, toDay: r.to });

/** A YYYY-MM-DD that names a real calendar day. Date.parse alone rolls 2026-02-31 over to March. */
const isRealDay = (day: string): boolean => {
  const t = Date.parse(day);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day;
};

const badRange = (r: Range): string | null => {
  if (!isRealDay(r.from) || !isRealDay(r.to)) return 'from and to must be real dates';
  const span = (Date.parse(r.to) - Date.parse(r.from)) / DAY_MS;
  if (span <= 0) return 'to must be after from';
  if (span > MAX_DAYS) return `range is limited to ${MAX_DAYS} days`;
  return null;
};

/**
 * The query API: a thin backend-for-frontend over the bounded contexts' public query use cases.
 * It joins their answers by day or charger for display and owns no metric formula: every number
 * comes from a context's domain function.
 */
export const buildApi = async (deps: ApiDeps): Promise<FastifyInstance> => {
  const app = Fastify({ logger: deps.logger ?? false, ajv: { customOptions: { removeAdditional: false } } });
  await app.register(cors, { origin: [...deps.corsOrigins] });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Charge Success Platform API',
        version: '1.0.0',
        description: `First-time charge success next to reported uptime, who failed, and who pays. ${NOTICE}`,
      },
      tags: [
        { name: 'fleet' },
        { name: 'chargers' },
        { name: 'who failed', description: 'Each failed attempt attributed to one side, with evidence' },
        {
          name: 'who pays',
          description: 'Card holds checked against the attempt they paid for: refunds and releases to make',
        },
        { name: 'compliance', description: 'Region rule packs over the measured facts' },
        { name: 'ops' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  const guard = (r: Range) => {
    const problem = badRange(r);
    if (problem) throw Object.assign(new Error(problem), { statusCode: 400 });
  };

  app.get('/healthz', { schema: { tags: ['ops'], hide: true } }, async () => ({ ok: true }));
  app.get('/readyz', { schema: { tags: ['ops'], hide: true } }, async (_req, reply) =>
    (await deps.ready()) ? { ready: true } : reply.code(503).send({ ready: false }),
  );

  app.get('/v1/meta', { schema: { tags: ['ops'], response: { 200: s.metaResponse } } }, async () => ({
    simulated: true,
    notice: NOTICE,
    defaultRange: deps.defaultRange,
    policies: deps.policies,
  }));

  app.get<{ Querystring: Range }>(
    '/v1/fleet/summary',
    {
      schema: {
        tags: ['fleet'],
        summary: 'FTCSR and attempt success next to reported uptime, for the whole fleet',
        querystring: s.rangeQuery,
        response: { 200: s.summaryResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const [attempts, uptime] = await Promise.all([
        deps.charging.fleet(instants(req.query)),
        deps.health.fleet(days(req.query)),
      ]);
      return {
        simulated: true,
        ...req.query,
        ftcsr: attempts.ftcsr,
        attemptSuccessRate: attempts.attemptSuccessRate,
        uptimePct: uptime.uptimePct,
        counts: attempts.counts,
        portTime: uptime.time,
      };
    },
  );

  app.get<{ Querystring: Range }>(
    '/v1/fleet/daily',
    {
      schema: {
        tags: ['fleet'],
        summary: 'The same metrics per UTC day',
        querystring: s.rangeQuery,
        response: { 200: s.dailyResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const [byDay, uptime] = await Promise.all([
        deps.charging.byDay(instants(req.query)),
        deps.health.byDay(days(req.query)),
      ]);
      const uptimeByDay = new Map(uptime.map((u) => [u.day, u.uptimePct]));
      const allDays = [...new Set([...byDay.map((d) => d.day), ...uptime.map((u) => u.day)])].sort();
      const charging = new Map(byDay.map((d) => [d.day, d]));
      return {
        simulated: true,
        days: allDays.map((day) => {
          const c = charging.get(day);
          return {
            day,
            ftcsr: c?.ftcsr ?? null,
            attemptSuccessRate: c?.attemptSuccessRate ?? null,
            uptimePct: uptimeByDay.get(day) ?? null,
            counts: c?.counts ?? { firstSucceeded: 0, firstFailed: 0, succeeded: 0, failed: 0, open: 0 },
          };
        }),
      };
    },
  );

  app.get<{ Querystring: Range & { firstOnly: boolean } }>(
    '/v1/fleet/failures',
    {
      schema: {
        tags: ['fleet'],
        summary: 'Failed attempts by failure reason, most frequent first',
        querystring: s.failuresQuery,
        response: { 200: s.failuresResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const reasons = await deps.charging.failureReasons({
        ...instants(req.query),
        firstOnly: req.query.firstOnly,
      });
      return { simulated: true, reasons };
    },
  );

  app.get<{ Querystring: Range }>(
    '/v1/fleet/attribution',
    {
      schema: {
        tags: ['who failed'],
        summary: 'Who failed: failed attempts by fault domain and by the rule that answered',
        querystring: s.rangeQuery,
        response: { 200: s.attributionResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      return { simulated: true, ...req.query, ...(await deps.diagnosis.summary(instants(req.query))) };
    },
  );

  app.get<{
    Querystring: Range & { chargerId?: string; domain?: FailureView['domain']; limit: number };
  }>(
    '/v1/failures',
    {
      schema: {
        tags: ['who failed'],
        summary:
          'Failed attempts, newest first: who failed, the rule, the MREC code, the next action, the evidence',
        querystring: s.failureCasesQuery,
        response: { 200: s.failureCasesResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const { chargerId, domain, limit } = req.query;
      const failures = await deps.diagnosis.failures({
        ...instants(req.query),
        limit,
        ...(chargerId ? { chargerId } : {}),
        ...(domain ? { domain } : {}),
      });
      return { simulated: true, failures };
    },
  );

  app.get<{ Querystring: Range }>(
    '/v1/payments/summary',
    {
      schema: {
        tags: ['who pays'],
        summary:
          'Who pays: payment findings by kind and status, and the money to refund and release, for holds placed in the range',
        querystring: s.rangeQuery,
        response: { 200: s.paymentSummaryResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      return { simulated: true, ...req.query, ...(await deps.payments.summary(instants(req.query))) };
    },
  );

  app.get<{
    Querystring: Range & {
      chargerId?: string;
      kind?: FindingFilter['kind'];
      status?: FindingFilter['status'];
      limit: number;
    };
  }>(
    '/v1/payments/findings',
    {
      schema: {
        tags: ['who pays'],
        summary:
          'Payment findings, newest hold first: the rule, the hold, the attempt it paid for, the money to move, the evidence',
        querystring: s.paymentFindingsQuery,
        response: { 200: s.paymentFindingsResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const { chargerId, kind, status, limit } = req.query;
      const findings = await deps.payments.findings({
        ...instants(req.query),
        limit,
        ...(chargerId ? { chargerId } : {}),
        ...(kind ? { kind } : {}),
        ...(status ? { status } : {}),
      });
      return { simulated: true, findings };
    },
  );

  app.get<{ Querystring: Range }>(
    '/v1/compliance/nevi',
    {
      schema: {
        tags: ['compliance'],
        summary:
          'NEVI port uptime (23 CFR 680.116), with and without the outages charger data evidences as excludable',
        querystring: s.rangeQuery,
        response: { 200: s.neviResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const r = await deps.nevi.uptime({ fromDay: req.query.from, toDay: req.query.to });
      if (!r.ok)
        throw Object.assign(
          new Error(`the range holds ${r.error.limit} or more failed attempts: ask for a shorter range`),
          { statusCode: 400 },
        );
      const { fromDay, toDay, ...report } = r.value;
      return {
        simulated: true,
        from: fromDay,
        to: toDay,
        ...report,
        exclusions: report.exclusions.map((e) => ({
          ...e,
          from: new Date(e.from).toISOString(),
          to: new Date(e.to).toISOString(),
        })),
      };
    },
  );

  app.get<{ Querystring: Range }>(
    '/v1/chargers',
    {
      schema: {
        tags: ['chargers'],
        summary: 'Per-charger metrics: where reported uptime and driver success disagree',
        querystring: s.rangeQuery,
        response: { 200: s.chargersResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const [charging, uptime] = await Promise.all([
        deps.charging.byCharger(instants(req.query)),
        deps.health.byCharger(days(req.query)),
      ]);
      const uptimeBy = new Map(uptime.map((u) => [u.chargerId, u.uptimePct]));
      return {
        simulated: true,
        chargers: charging.map((c) => ({
          chargerId: c.chargerId,
          ftcsr: c.ftcsr,
          attemptSuccessRate: c.attemptSuccessRate,
          uptimePct: uptimeBy.get(c.chargerId) ?? null,
          counts: c.counts,
        })),
      };
    },
  );

  app.get<{
    Params: { chargerId: string };
    Querystring: Range & { status?: 'Open' | 'Succeeded' | 'Failed'; limit: number };
  }>(
    '/v1/chargers/:chargerId/attempts',
    {
      schema: {
        tags: ['chargers'],
        summary: 'Attempts at one charger, newest first, with the evidence that decided each',
        params: {
          type: 'object',
          required: ['chargerId'],
          properties: { chargerId: { type: 'string', maxLength: 48 } },
        },
        querystring: s.attemptsQuery,
        response: { 200: s.attemptsResponse, 400: s.problem },
      },
    },
    async (req) => {
      guard(req.query);
      const { status, limit } = req.query;
      const attempts = await deps.charging.attempts({
        ...instants(req.query),
        chargerId: req.params.chargerId,
        limit,
        ...(status ? { status } : {}),
      });
      return { simulated: true, attempts };
    },
  );

  app.get<{ Params: { chargerId: string } }>(
    '/v1/chargers/:chargerId/ports',
    {
      schema: {
        tags: ['chargers'],
        summary: 'Current reported state of each port',
        params: {
          type: 'object',
          required: ['chargerId'],
          properties: { chargerId: { type: 'string', maxLength: 48 } },
        },
        response: { 200: s.portsResponse },
      },
    },
    async (req) => ({ simulated: true, ports: await deps.health.portStates(req.params.chargerId) }),
  );

  return app;
};
