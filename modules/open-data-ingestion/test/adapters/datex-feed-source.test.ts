import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { ok, unwrap } from '@csp/shared-kernel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatexFeedSource } from '../../src/adapters/outbound/datex-feed-source.ts';
import { routeByFormat } from '../../src/adapters/outbound/feed-source-router.ts';
import type { FeedDefinition, FeedSource } from '../../src/application/ports/feed-source.ts';
import { FeedId } from '../../src/domain/feed-snapshot.ts';
import {
  ALL_HOURS,
  chargingPoint,
  container,
  site,
  siteStatus,
  statusDoc,
  tableDoc,
} from '../datex-builders.ts';

type Reply = { status?: number; body: unknown; headers?: Record<string, string> };

let server: Server;
let base = '';
const replies: Record<string, Reply[]> = {};
const requests: { url: string; headers: IncomingMessage['headers'] }[] = [];

// Like the access point: gzip when asked, 406 when not.
const respond = (req: IncomingMessage, res: ServerResponse): void => {
  requests.push({ url: req.url ?? '', headers: req.headers });
  if (!String(req.headers['accept-encoding'] ?? '').includes('gzip')) {
    res.statusCode = 406;
    res.end('gzip required');
    return;
  }
  const reply = replies[req.url ?? '']?.shift();
  if (!reply) {
    res.statusCode = 404;
    res.end();
    return;
  }
  res.statusCode = reply.status ?? 200;
  for (const [k, v] of Object.entries(reply.headers ?? {})) res.setHeader(k, v);
  res.setHeader('content-type', 'application/json');
  res.setHeader('content-encoding', 'gzip');
  res.end(gzipSync(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)));
};

beforeAll(async () => {
  server = createServer(respond);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  requests.length = 0;
  for (const k of Object.keys(replies)) delete replies[k];
});

const STATUSES = '/statuses?minPower=50000';
const TABLE = '/locations?minPower=50000';
const feed = (over: Partial<FeedDefinition> = {}): FeedDefinition => ({
  id: unwrap(FeedId.of('eu-test')),
  format: { kind: 'DatexAfir', tableUrl: `${base}${TABLE}`, tableRefreshSeconds: 3_600 },
  url: `${base}${STATUSES}`,
  intervalSeconds: 300,
  clientNameHeader: 'Digitraffic-User',
  ...over,
});
const statuses = (value = 'available') =>
  statusDoc([
    siteStatus('S1', [
      { id: 'E1', value },
      { id: 'E2', value },
    ]),
  ]);
const table = (kw = 150) =>
  tableDoc([
    site('S1', [chargingPoint('E1', [kw * 1000]), chargingPoint('E2', [kw * 1000])], {
      operatingHours: ALL_HOURS,
    }),
  ]);
const queue = (path: string, ...r: Reply[]) => {
  replies[path] = [...(replies[path] ?? []), ...r];
};

let now = Date.parse('2026-12-23T00:00:00Z');
const source = () => createDatexFeedSource({ pageDelayMs: 0, timeoutMs: 2_000, now: () => now });

describe('HTTP DATEX II AFIR feed source', () => {
  it('reads the statuses and the table, gzipped, naming itself only by the generic client name', async () => {
    queue(STATUSES, { body: statuses() });
    queue(TABLE, { body: table() });
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toBeNull();
    expect(got.pages.map((p) => [p.url, p.httpStatus, p.reused ?? false])).toEqual([
      [`${base}${STATUSES}`, 200, false],
      [`${base}${TABLE}`, 200, false],
    ]);
    expect(got.content.reports.map((r) => [r.evseKey, r.status, r.description.maxPowerKw])).toEqual([
      ['S1/E1', { kind: 'Ocpi', status: 'Available' }, 150],
      ['S1/E2', { kind: 'Ocpi', status: 'Available' }, 150],
    ]);
    // The archived body is the JSON as decoded, not the gzip on the wire.
    expect(JSON.parse(new TextDecoder().decode(got.pages[0]?.body))).toEqual(statuses());
    for (const r of requests) {
      expect(r.headers['user-agent']).toBe('csp-open-data-collector/0.1');
      expect(r.headers['digitraffic-user']).toBe('csp-open-data-collector/0.1');
      expect(r.headers['accept-encoding']).toBe('gzip');
    }
  });

  it('reuses the table until it is due again, listing it as reused, then reads it afresh', async () => {
    const s = source();
    queue(STATUSES, { body: statuses() }, { body: statuses('charging') }, { body: statuses() });
    queue(TABLE, { body: table(150) }, { body: table(350) });
    const first = unwrap(await s.fetch(feed()));
    const readAt = s.tableReadAt('eu-test');
    expect(readAt).toBe(now);

    now += 3_599_000;
    const second = unwrap(await s.fetch(feed()));
    expect(requests.map((r) => r.url)).toEqual([STATUSES, TABLE, STATUSES]);
    expect(second.stoppedEarly).toBeNull();
    expect(second.pages.map((p) => p.reused ?? false)).toEqual([false, true]);
    expect(second.pages[1]?.body).toBe(first.pages[1]?.body);
    expect(second.content.reports.map((r) => [r.status, r.description.maxPowerKw])).toEqual([
      [{ kind: 'Ocpi', status: 'Charging' }, 150],
      [{ kind: 'Ocpi', status: 'Charging' }, 150],
    ]);

    now += 1_000;
    const third = unwrap(await s.fetch(feed()));
    expect(requests.map((r) => r.url)).toEqual([STATUSES, TABLE, STATUSES, STATUSES, TABLE]);
    expect(third.pages.map((p) => p.reused ?? false)).toEqual([false, false]);
    expect(third.content.reports.map((r) => r.description.maxPowerKw)).toEqual([350, 350]);
    expect(s.tableReadAt('eu-test')).toBe(now);
  });

  it('a status publication that fails is a failed poll with its evidence, and the table is not asked for', async () => {
    queue(STATUSES, { status: 503, body: 'busy', headers: { 'retry-after': '120' } });
    const got = await source().fetch(feed());
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.error).toMatchObject({ kind: 'RateLimited', detail: 'HTTP 503', retryAfterMs: 120_000 });
    expect(got.error.pages.map((p) => p.httpStatus)).toEqual([503]);
    expect(requests.map((r) => r.url)).toEqual([STATUSES]);
  });

  it('refuses a status body that is not JSON, or not a DATEX II status publication', async () => {
    queue(STATUSES, { body: '<html>maintenance</html>' }, { body: table() });
    const notJson = await source().fetch(feed());
    expect(notJson.ok ? null : notJson.error).toMatchObject({
      kind: 'NotJson',
      pages: [{ httpStatus: 200 }],
    });
    const notStatus = await source().fetch(feed());
    expect(notStatus.ok ? null : notStatus.error).toMatchObject({
      kind: 'NotDatex',
      detail: 'no EnergyInfrastructureStatusPublication in the DATEX II payload',
    });
  });

  it('when the table fails, keeps the last good one, says so as a partial poll, and tries again next poll', async () => {
    const s = source();
    queue(STATUSES, { body: statuses() }, { body: statuses() }, { body: statuses() });
    queue(TABLE, { body: table(150) }, { status: 500, body: 'oops' }, { body: table(350) });
    await s.fetch(feed());
    const readAt = now;
    now += 3_600_000;
    const partial = unwrap(await s.fetch(feed()));
    expect(partial.stoppedEarly).toEqual({
      kind: 'Http',
      detail: `table publication: HTTP 500; descriptions from the table read at ${new Date(readAt).toISOString()}`,
      retryAfterMs: null,
    });
    expect(partial.pages.map((p) => [p.httpStatus, p.reused ?? false])).toEqual([
      [200, false],
      [500, false],
      [200, true],
    ]);
    expect(partial.content.reports.map((r) => r.description.maxPowerKw)).toEqual([150, 150]);
    now += 300_000;
    const recovered = unwrap(await s.fetch(feed()));
    expect(recovered.stoppedEarly).toBeNull();
    expect(recovered.content.reports.map((r) => r.description.maxPowerKw)).toEqual([350, 350]);
  });

  it('with no table yet, reports every status undescribed and says why', async () => {
    queue(STATUSES, { body: statuses() });
    queue(TABLE, { body: statuses() });
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toEqual({
      kind: 'NotDatex',
      detail:
        'table publication: no EnergyInfrastructureTablePublication in the DATEX II payload; no table yet, so charging points are undescribed',
      retryAfterMs: null,
    });
    expect(got.content.reports.map((r) => r.description)).toEqual([
      { maxPowerKw: null, accessHours: { kind: 'NotPublished' } },
      { maxPowerKw: null, accessHours: { kind: 'NotPublished' } },
    ]);
  });

  it('never takes up a table the publisher marked incomplete', async () => {
    const s = source();
    const incomplete = table(350);
    incomplete.messageContainer.exchangeInformation.dynamicInformation.completedPaylod = false;
    queue(STATUSES, { body: statuses() }, { body: statuses() });
    queue(TABLE, { body: table(150) }, { body: incomplete });
    await s.fetch(feed());
    now += 3_600_000;
    const got = unwrap(await s.fetch(feed()));
    expect(got.stoppedEarly?.kind).toBe('Incomplete');
    expect(got.content.reports.map((r) => r.description.maxPowerKw)).toEqual([150, 150]);
  });

  it('never takes up a table publication without its list of tables, so descriptions are not wiped', async () => {
    const s = source();
    const noTables = container('aegiEnergyInfrastructureTablePublication', {
      lang: 'en',
      energyInfrastructureTable: {},
    });
    queue(STATUSES, { body: statuses() }, { body: statuses() });
    queue(TABLE, { body: table(150) }, { body: noTables });
    await s.fetch(feed());
    const readAt = now;
    now += 3_600_000;
    const got = unwrap(await s.fetch(feed()));
    expect(got.stoppedEarly).toEqual({
      kind: 'NotDatex',
      detail: `table publication: energyInfrastructureTable does not list at least one table; descriptions from the table read at ${new Date(readAt).toISOString()}`,
      retryAfterMs: null,
    });
    expect(got.content.reports.map((r) => r.description.maxPowerKw)).toEqual([150, 150]);
    expect(s.tableReadAt('eu-test')).toBe(readAt);
  });

  it('an incomplete status publication still carries a failed table, with its Retry-After', async () => {
    queue(STATUSES, { body: statusDoc([siteStatus('S1', [{ id: 'E1', value: 'available' }])], {}, false) });
    queue(TABLE, { status: 503, body: 'busy', headers: { 'retry-after': '600' } });
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toEqual({
      kind: 'Incomplete',
      detail:
        'status publication marked incomplete (completedPaylod false); table publication: HTTP 503; no table yet, so charging points are undescribed',
      retryAfterMs: 600_000,
    });
  });

  it('a status publication marked incomplete is a partial poll, so nothing is taken to have vanished', async () => {
    queue(STATUSES, { body: statusDoc([siteStatus('S1', [{ id: 'E1', value: 'available' }])], {}, false) });
    queue(TABLE, { body: table() });
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toEqual({
      kind: 'Incomplete',
      detail: 'status publication marked incomplete (completedPaylod false)',
      retryAfterMs: null,
    });
    expect(got.content.reports).toHaveLength(1);
  });

  it('stops at the byte cap', async () => {
    queue(STATUSES, { body: statuses() });
    const got = await createDatexFeedSource({ pageDelayMs: 0, maxPageBytes: 100 }).fetch(feed());
    expect(got.ok ? null : got.error).toMatchObject({ kind: 'TooLarge', pages: [] });
  });

  it('without a client name header, sends only the User-Agent', async () => {
    queue(STATUSES, { body: statuses() });
    queue(TABLE, { body: table() });
    const { clientNameHeader: _, ...plain } = feed();
    unwrap(await source().fetch(plain));
    expect(requests[0]?.headers['digitraffic-user']).toBeUndefined();
  });

  it('a feed of another format sent here is a wiring bug, not a fetch failure', async () => {
    await expect(source().fetch(feed({ format: { kind: 'OcpiLocations' } }))).rejects.toThrow(
      /routed to the wrong source/,
    );
  });
});

describe('routing by format', () => {
  it('sends each feed to the source for its format', async () => {
    const seen: string[] = [];
    const fake = (name: string): FeedSource => ({
      fetch: async (f) => {
        seen.push(`${name}:${f.id}`);
        return ok({
          pages: [],
          content: { reports: [], rejected: [], nonStandardEnvelope: null },
          stoppedEarly: null,
        });
      },
    });
    const route = routeByFormat({ OcpiLocations: fake('ocpi'), DatexAfir: fake('datex') });
    await route.fetch(feed());
    await route.fetch(feed({ id: unwrap(FeedId.of('uk-test')), format: { kind: 'OcpiLocations' } }));
    expect(seen).toEqual(['datex:eu-test', 'ocpi:uk-test']);
  });
});
