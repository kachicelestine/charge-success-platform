import { DEFAULT_POLICIES } from '@csp/charging-sessions';
import { playOffline, runOffline, SMOKE } from '@csp/scenarios';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApi } from '../src/app.ts';

let app: FastifyInstance;
let report: Awaited<ReturnType<typeof runOffline>>;
const range = 'from=2026-03-02&to=2026-03-04';

beforeAll(async () => {
  const { pipeline } = await playOffline(SMOKE);
  report = await runOffline(SMOKE);
  app = await buildApi({
    charging: pipeline.queries.charging,
    health: pipeline.queries.health,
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
      ]),
    );
  });
});
