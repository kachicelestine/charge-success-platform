import { DEFAULT_POLICIES } from '@csp/charging-sessions';
import { type FailureView, summariseFailures } from '@csp/diagnostics';
import type { FindingView } from '@csp/payment-assurance';
import { MIXED_FAULTS, PAYMENT_FAULTS, playOffline, runOffline, SMOKE } from '@csp/scenarios';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi } from '../src/app.ts';

let app: FastifyInstance;
let report: Awaited<ReturnType<typeof runOffline>>;
let replayed: readonly FailureView[];
const range = 'from=2026-03-02&to=2026-03-04';

beforeAll(async () => {
  const { pipeline } = await playOffline(SMOKE);
  report = await runOffline(SMOKE);
  replayed = await pipeline.queries.diagnosis.failures({
    from: '2026-03-02T00:00:00.000Z',
    to: '2026-03-04T00:00:00.000Z',
    limit: 10_000,
  });
  app = await buildApi({
    charging: pipeline.queries.charging,
    health: pipeline.queries.health,
    diagnosis: pipeline.queries.diagnosis,
    nevi: pipeline.queries.nevi,
    payments: pipeline.queries.payments,
    ready: async () => true,
    defaultRange: { from: '2026-03-02', to: '2026-03-04' },
    policies: { success: DEFAULT_POLICIES.success.version },
    corsOrigins: ['http://localhost:10030'],
  });
}, 60_000);
afterAll(async () => app?.close());

const get = async (url: string) => {
  const r = await app.inject({ method: 'GET', url });
  return { status: r.statusCode, body: r.json() };
};

describe('query API', () => {
  it('reports the same headline numbers as the offline scenario report', async () => {
    const { status, body } = await get(`/v1/fleet/summary?${range}`);
    expect(status).toBe(200);
    expect(body.simulated).toBe(true);
    expect(body.ftcsr).toBe(report.ftcsr);
    expect(body.attemptSuccessRate).toBe(report.attemptSuccessRate);
    expect(body.uptimePct).toBe(report.reportedUptimePct);
    expect(body.uptimePct).toBeGreaterThan(body.ftcsr * 100); // the paradox the product exists for
  });

  it('joins daily and per-charger answers from both contexts', async () => {
    const daily = await get(`/v1/fleet/daily?${range}`);
    expect(daily.body.days.map((d: { day: string }) => d.day)).toEqual(['2026-03-02', '2026-03-03']);
    const chargers = await get(`/v1/chargers?${range}`);
    expect(chargers.body.chargers).toHaveLength(SMOKE.chargers);
    expect(
      chargers.body.chargers.map((c: { chargerId: string; ftcsr: number | null }) => [c.chargerId, c.ftcsr]),
    ).toEqual(report.perCharger.map((c) => [c.chargerId, c.ftcsr]));
  });

  it('breaks failures down by reason, matching the offline report', async () => {
    const { body } = await get(`/v1/fleet/failures?${range}`);
    expect(
      Object.fromEntries(body.reasons.map((r: { reason: string; count: number }) => [r.reason, r.count])),
    ).toEqual(report.failureReasons);
    const counts = body.reasons.map((r: { count: number }) => r.count);
    expect([...counts].sort((a, b) => b - a)).toEqual(counts);
  });

  it('lists attempts newest first with their evidence, and port states', async () => {
    const id = report.perCharger[0]?.chargerId ?? '';
    const { body } = await get(`/v1/chargers/${id}/attempts?${range}&status=Failed&limit=5`);
    expect(body.attempts.length).toBeGreaterThan(0);
    expect(body.attempts.length).toBeLessThanOrEqual(5);
    for (const a of body.attempts) {
      expect(a.status).toBe('Failed');
      expect(a.evidence.length).toBeGreaterThan(0);
    }
    const starts = body.attempts.map((a: { startedAt: string }) => a.startedAt);
    expect([...starts].sort().reverse()).toEqual(starts);
    const ports = await get(`/v1/chargers/${id}/ports`);
    expect(ports.body.ports.length).toBeGreaterThan(0);
  });

  it('validates input and publishes an OpenAPI 3.1 document', async () => {
    expect((await get('/v1/fleet/summary?from=2026-03-04&to=2026-03-02')).status).toBe(400);
    expect((await get('/v1/fleet/summary?from=yesterday&to=2026-03-02')).status).toBe(400);
    expect((await get('/v1/fleet/summary?from=2026-03-02')).status).toBe(400);
    // A day that doesn't exist is the caller's mistake (400), not a database error (500).
    expect(await get('/v1/fleet/summary?from=2026-02-31&to=2026-03-04')).toMatchObject({
      status: 400,
      body: { message: 'from and to must be real dates' },
    });
    expect(await get('/v1/fleet/summary?from=2024-12-01&to=2026-03-04')).toMatchObject({
      status: 400,
      body: { message: 'range is limited to 400 days' },
    });
    const spec = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(spec.json().openapi).toBe('3.1.0');
    expect(Object.keys(spec.json().paths)).toEqual(
      expect.arrayContaining([
        '/v1/fleet/summary',
        '/v1/fleet/daily',
        '/v1/chargers',
        '/v1/chargers/{chargerId}/attempts',
        '/v1/fleet/attribution',
        '/v1/failures',
        '/v1/compliance/nevi',
        '/v1/payments/summary',
        '/v1/payments/findings',
      ]),
    );
  });
});

describe('query API: who failed', () => {
  it('summarises failures by fault domain and by rule, as the diagnostics domain does', async () => {
    expect(replayed.length).toBeGreaterThan(0);
    const { status, body } = await get(`/v1/fleet/attribution?${range}`);
    expect(status).toBe(200);
    expect(body).toEqual({
      simulated: true,
      from: '2026-03-02',
      to: '2026-03-04',
      ...summariseFailures(replayed),
    });
    // Every failed attempt the charging context counted has exactly one answer.
    const reasons = await get(`/v1/fleet/failures?${range}`);
    const failed = reasons.body.reasons.reduce((n: number, r: { count: number }) => n + r.count, 0);
    expect(body.failures).toBe(failed);
  });

  it('lists every failure with its answer and evidence, newest first, as the replay holds it', async () => {
    const { status, body } = await get(`/v1/failures?${range}&limit=1000`);
    expect(status).toBe(200);
    expect(body.failures).toEqual(replayed);
    const starts = body.failures.map((f: FailureView) => f.startedAt);
    expect([...starts].sort().reverse()).toEqual(starts);
    for (const f of body.failures as FailureView[]) {
      expect(f.evidence.length).toBeGreaterThan(0);
      expect(f.revision).toBeGreaterThanOrEqual(1);
    }
  });

  it('filters by charger and by domain, and caps the page', async () => {
    const one = replayed[0] as FailureView;
    const byCharger = await get(`/v1/failures?${range}&chargerId=${one.chargerId}&limit=1000`);
    expect(byCharger.body.failures).toEqual(replayed.filter((f) => f.chargerId === one.chargerId));
    const byDomain = await get(`/v1/failures?${range}&domain=${one.domain}&limit=1000`);
    expect(byDomain.body.failures).toEqual(replayed.filter((f) => f.domain === one.domain));
    expect((await get(`/v1/failures?${range}&limit=2`)).body.failures).toEqual(replayed.slice(0, 2));
  });

  it('refuses an unknown domain, a page size out of bounds and an impossible range', async () => {
    expect((await get(`/v1/failures?${range}&domain=Driver`)).status).toBe(400);
    expect((await get(`/v1/failures?${range}&limit=0`)).status).toBe(400);
    expect((await get(`/v1/failures?${range}&limit=1001`)).status).toBe(400);
    expect((await get('/v1/fleet/attribution?from=2026-03-04&to=2026-03-02')).status).toBe(400);
    expect((await get('/v1/failures?from=2026-02-31&to=2026-03-04')).status).toBe(400);
  });
});

describe('query API: NEVI uptime', () => {
  // A small fleet with power faults, so real exclusions go through the response schema.
  const spec = { ...MIXED_FAULTS, chargers: 4, days: 2 };
  let nevi: FastifyInstance;
  let expected: Awaited<
    ReturnType<Awaited<ReturnType<typeof playOffline>>['pipeline']['queries']['nevi']['uptime']>
  >;
  beforeAll(async () => {
    const { pipeline } = await playOffline(spec);
    expected = await pipeline.queries.nevi.uptime({ fromDay: '2026-03-02', toDay: '2026-03-04' });
    nevi = await buildApi({
      charging: pipeline.queries.charging,
      health: pipeline.queries.health,
      diagnosis: pipeline.queries.diagnosis,
      nevi: pipeline.queries.nevi,
      payments: pipeline.queries.payments,
      ready: async () => true,
      defaultRange: { from: '2026-03-02', to: '2026-03-04' },
      policies: {},
      corsOrigins: [],
    });
  }, 60_000);
  afterAll(async () => nevi?.close());

  it('serves the pack as compliance computes it, every field kept, instants as ISO 8601', async () => {
    const r = await nevi.inject({ method: 'GET', url: '/v1/compliance/nevi?from=2026-03-02&to=2026-03-04' });
    expect(r.statusCode).toBe(200);
    if (!expected.ok) throw new Error('refused');
    const { fromDay, toDay, ...report } = expected.value;
    expect(report.exclusions.length).toBeGreaterThan(0);
    expect(r.json()).toEqual({
      simulated: true,
      from: fromDay,
      to: toDay,
      ...report,
      exclusions: report.exclusions.map((e) => ({
        ...e,
        from: new Date(e.from).toISOString(),
        to: new Date(e.to).toISOString(),
      })),
    });
    expect(r.json().fleet.uptimeWithExclusionsPct).toBeGreaterThan(r.json().fleet.uptimePct);
  });

  it('refuses an impossible range', async () => {
    const r = await nevi.inject({ method: 'GET', url: '/v1/compliance/nevi?from=2026-03-04&to=2026-03-02' });
    expect(r.statusCode).toBe(400);
  });
});

describe('query API: who pays', () => {
  // Enough chargers and days that every provider fault is injected, so every finding kind and both
  // match methods go through the response schema.
  const spec = { ...PAYMENT_FAULTS, chargers: 12, days: 3 };
  const window = { from: '2026-03-02T00:00:00.000Z', to: '2026-03-05T00:00:00.000Z' };
  const days = 'from=2026-03-02&to=2026-03-05';
  let pays: FastifyInstance;
  let findings: readonly FindingView[];
  let summary: Awaited<
    ReturnType<Awaited<ReturnType<typeof playOffline>>['pipeline']['queries']['payments']['summary']>
  >;
  beforeAll(async () => {
    const { pipeline } = await playOffline(spec);
    findings = await pipeline.queries.payments.findings({ ...window, limit: 10_000 });
    summary = await pipeline.queries.payments.summary(window);
    pays = await buildApi({
      charging: pipeline.queries.charging,
      health: pipeline.queries.health,
      diagnosis: pipeline.queries.diagnosis,
      nevi: pipeline.queries.nevi,
      payments: pipeline.queries.payments,
      ready: async () => true,
      defaultRange: { from: '2026-03-02', to: '2026-03-05' },
      policies: {},
      corsOrigins: [],
    });
  }, 60_000);
  afterAll(async () => pays?.close());
  const ask = async (url: string) => {
    const r = await pays.inject({ method: 'GET', url });
    return { status: r.statusCode, body: r.json() };
  };

  it('summarises findings by kind and the money to move, as payment-assurance does', async () => {
    const { status, body } = await ask(`/v1/payments/summary?${days}`);
    expect(status).toBe(200);
    expect(body).toEqual({ simulated: true, from: '2026-03-02', to: '2026-03-05', ...summary });
    expect(body.byKind.map((k: { kind: string }) => k.kind)).toEqual([
      'DoubleHold',
      'ChargedForFailedAttempt',
      'CaptureExceedsHold',
      'StaleHold',
    ]);
    expect(body.atIssue).toHaveLength(1);
    expect(body.atIssue[0].refundMinor + body.atIssue[0].releaseMinor).toBeGreaterThan(0);
  });

  it('lists every finding, newest hold first, every field kept, as the replay holds it', async () => {
    const { status, body } = await ask(`/v1/payments/findings?${days}&limit=1000`);
    expect(status).toBe(200);
    expect(body.findings).toEqual(findings);
    expect(new Set(findings.map((f) => f.kind)).size).toBe(4);
    expect(new Set(findings.map((f) => f.attempt.matchedBy))).toEqual(new Set(['token', 'evse-time']));
    const placed = body.findings.map((f: FindingView) => f.placedAt);
    expect([...placed].sort().reverse()).toEqual(placed);
  });

  it('filters by charger, kind and status, and caps the page', async () => {
    const one = findings[0] as FindingView;
    const byCharger = await ask(`/v1/payments/findings?${days}&chargerId=${one.chargerId}&limit=1000`);
    expect(byCharger.body.findings).toEqual(findings.filter((f) => f.chargerId === one.chargerId));
    const byKind = await ask(`/v1/payments/findings?${days}&kind=${one.kind}&limit=1000`);
    expect(byKind.body.findings).toEqual(findings.filter((f) => f.kind === one.kind));
    const open = await ask(`/v1/payments/findings?${days}&status=Open&limit=1000`);
    expect(open.body.findings).toEqual(findings.filter((f) => f.status === 'Open'));
    expect((await ask(`/v1/payments/findings?${days}&limit=2`)).body.findings).toEqual(findings.slice(0, 2));
  });

  it('refuses an unknown kind or status, a page size out of bounds and an impossible range', async () => {
    expect((await ask(`/v1/payments/findings?${days}&kind=Overcharge`)).status).toBe(400);
    expect((await ask(`/v1/payments/findings?${days}&status=Closed`)).status).toBe(400);
    expect((await ask(`/v1/payments/findings?${days}&limit=0`)).status).toBe(400);
    expect((await ask(`/v1/payments/findings?${days}&limit=1001`)).status).toBe(400);
    expect((await ask('/v1/payments/summary?from=2026-03-05&to=2026-03-02')).status).toBe(400);
    expect((await ask('/v1/payments/findings?from=2026-02-31&to=2026-03-05')).status).toBe(400);
  });
});
