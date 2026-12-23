import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { unwrap } from '@csp/shared-kernel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHttpFeedSource } from '../../src/adapters/outbound/http-feed-source.ts';
import { retryAfterMs } from '../../src/adapters/outbound/http-get.ts';
import type { FeedDefinition } from '../../src/application/ports/feed-source.ts';
import { FeedId } from '../../src/domain/feed-snapshot.ts';

type Handler = (req: IncomingMessage, res: ServerResponse, base: string) => void;

let server: Server;
let base = '';
let handler: Handler = (_req, res) => res.end();
const requests: { url: string; headers: IncomingMessage['headers'] }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', headers: req.headers });
    handler(req, res, base);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  requests.length = 0;
});

const feed = (path = '/locations'): FeedDefinition => ({
  id: unwrap(FeedId.of('uk-test')),
  format: { kind: 'OcpiLocations' },
  url: `${base}${path}`,
  intervalSeconds: 300,
});
const page = (uids: string[]) =>
  JSON.stringify({
    status_code: 1000,
    data: [
      {
        id: 'L',
        publish: true,
        evses: uids.map((uid) => ({ uid, status: 'AVAILABLE', last_updated: '2026-12-22T18:00:00Z' })),
      },
    ],
  });
const source = (opts: Parameters<typeof createHttpFeedSource>[0] = {}) =>
  createHttpFeedSource({ pageDelayMs: 0, timeoutMs: 2_000, ...opts });

describe('HTTP OCPI feed source', () => {
  it('follows rel="next" through every page, sending a generic User-Agent', async () => {
    handler = (req, res, b) => {
      const offset = Number(new URL(req.url ?? '/', b).searchParams.get('offset') ?? 0);
      if (offset < 100) res.setHeader('link', `<${b}/locations?offset=${offset + 50}>; rel="next"`);
      res.setHeader('content-type', 'application/json');
      res.end(page([`E${offset}`]));
    };
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toBeNull();
    expect(got.pages.map((p) => p.httpStatus)).toEqual([200, 200, 200]);
    expect(got.content.reports.map((r) => r.evseKey)).toEqual(['L/E0', 'L/E50', 'L/E100']);
    expect(requests[0]?.headers['user-agent']).toBe('csp-open-data-collector/0.1');
  });

  it('revalidates with the ETag and reuses the stored page and its next link on 304', async () => {
    handler = (req, res, b) => {
      const second = (req.url ?? '').includes('p=2');
      const etag = second ? 'W/"two"' : 'W/"one"';
      if (req.headers['if-none-match'] === etag) {
        res.statusCode = 304;
        res.setHeader('etag', etag);
        res.end();
        return;
      }
      res.setHeader('etag', etag);
      if (!second) res.setHeader('link', `<${b}/locations?p=2>; rel="next"`);
      res.end(page([second ? 'B' : 'A']));
    };
    const s = source();
    unwrap(await s.fetch(feed()));
    const again = unwrap(await s.fetch(feed()));
    expect(again.pages.map((p) => [p.httpStatus, p.notModified])).toEqual([
      [304, true],
      [304, true],
    ]);
    expect(again.content.reports.map((r) => r.evseKey)).toEqual(['L/A', 'L/B']);
    expect(requests.slice(2).map((r) => r.headers['if-none-match'])).toEqual(['W/"one"', 'W/"two"']);
  });

  it('a 429 fails the poll, keeps the body as evidence and passes on Retry-After', async () => {
    handler = (_req, res) => {
      res.statusCode = 429;
      res.setHeader('retry-after', '120');
      res.end('slow down');
    };
    const got = await source().fetch(feed());
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.error).toMatchObject({ kind: 'RateLimited', retryAfterMs: 120_000 });
    expect(new TextDecoder().decode(got.error.pages[0]?.body)).toBe('slow down');
  });

  it('a failure after the first page gives a partial poll with what was read', async () => {
    handler = (req, res, b) => {
      if ((req.url ?? '').includes('p=2')) {
        res.statusCode = 500;
        res.end('oops');
        return;
      }
      res.setHeader('link', `<${b}/locations?p=2>; rel="next"`);
      res.end(page(['A']));
    };
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toEqual({ kind: 'Http', detail: 'HTTP 500', retryAfterMs: null });
    expect(got.content.reports.map((r) => r.evseKey)).toEqual(['L/A']);
    expect(got.pages.map((p) => p.httpStatus)).toEqual([200, 500]);
  });

  it('keeps the Retry-After of a page that was rate-limited mid-feed', async () => {
    handler = (req, res, b) => {
      if ((req.url ?? '').includes('p=2')) {
        res.statusCode = 429;
        res.setHeader('retry-after', '3600');
        res.end('slow down');
        return;
      }
      res.setHeader('link', `<${b}/locations?p=2>; rel="next"`);
      res.end(page(['A']));
    };
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toEqual({ kind: 'RateLimited', detail: 'HTTP 429', retryAfterMs: 3_600_000 });
    expect(got.content.reports).toHaveLength(1);
  });

  it('a next link that is not a URL stops the poll as partial, so unread pages are not taken as gone', async () => {
    handler = (_req, res) => {
      res.setHeader('link', '<http://[>; rel="next"');
      res.end(page(['A']));
    };
    const got = unwrap(await source().fetch(feed()));
    expect(got.stoppedEarly).toMatchObject({
      kind: 'NotLocations',
      detail: 'next link http://[ is not a URL',
    });
    expect(got.content.reports.map((r) => r.evseKey)).toEqual(['L/A']);
  });

  it('counts a page served from the cache against the poll byte cap', async () => {
    let firstSize = 200;
    handler = (req, res, b) => {
      const second = (req.url ?? '').includes('p=2');
      const etag = second ? '"two"' : `"one-${firstSize}"`;
      if (req.headers['if-none-match'] === etag) {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.setHeader('etag', etag);
      if (!second) res.setHeader('link', `<${b}/locations?p=2>; rel="next"`);
      res.end(page([second ? 'B' : 'A']).padEnd(second ? 600 : firstSize, ' '));
    };
    const s = source({ maxPollBytes: 1_000 });
    expect(unwrap(await s.fetch(feed())).stoppedEarly).toBeNull();
    firstSize = 500;
    // 500 fresh bytes leave 500 for the cached 600-byte page: over the cap, as if it were fresh.
    expect(unwrap(await s.fetch(feed())).stoppedEarly).toMatchObject({ kind: 'TooLarge' });
  });

  it('keeps the ETag cache to one poll, even when page URLs change every poll', async () => {
    let round = 0;
    handler = (req, res, b) => {
      const url = req.url ?? '';
      res.setHeader('etag', `"${url}"`);
      if (!url.includes('c=')) res.setHeader('link', `<${b}/locations?c=${++round}>; rel="next"`);
      res.end(page([url.includes('c=') ? 'B' : 'A']));
    };
    const s = source();
    for (let i = 0; i < 5; i++) expect(unwrap(await s.fetch(feed())).stoppedEarly).toBeNull();
    expect(s.cacheSize('uk-test').entries).toBe(2);

    // Polls that stop early keep no more pages than one poll may read.
    handler = (req, res, b) => {
      res.setHeader('etag', `"${req.url}"`);
      res.setHeader('link', `<${b}/locations?c=${++round}>; rel="next"`);
      res.end(page(['A']));
    };
    const capped = source({ maxPages: 2 });
    for (let i = 0; i < 5; i++)
      expect(unwrap(await capped.fetch(feed())).stoppedEarly).toMatchObject({ kind: 'TooLarge' });
    expect(capped.cacheSize('uk-test').entries).toBe(2);
  });

  it('refuses a body that is not JSON or not a list of locations', async () => {
    handler = (_req, res) => res.end('<html>maintenance</html>');
    const notJson = await source().fetch(feed());
    expect(!notJson.ok && notJson.error.kind).toBe('NotJson');
    handler = (_req, res) => res.end(JSON.stringify({ status_code: 2001, status_message: 'Invalid' }));
    const notLocations = await source().fetch(feed());
    expect(!notLocations.ok && notLocations.error).toMatchObject({
      kind: 'NotLocations',
      detail: 'OCPI status_code 2001',
    });
  });

  it('stops reading a page over the byte cap', async () => {
    handler = (_req, res) => {
      res.write('['.padEnd(4096, ' '));
      res.end(']');
    };
    const got = await source({ maxPageBytes: 1024 }).fetch(feed());
    expect(!got.ok && got.error.kind).toBe('TooLarge');
  });

  it('never follows a next link to another origin, a loop, or past the page cap', async () => {
    handler = (_req, res) => {
      res.setHeader('link', '<https://elsewhere.example/locations>; rel="next"');
      res.end(page(['A']));
    };
    expect(unwrap(await source().fetch(feed())).stoppedEarly).toMatchObject({
      kind: 'NotLocations',
      detail: 'next page is on another origin',
    });

    handler = (_req, res, b) => {
      res.setHeader('link', `<${b}/locations>; rel="next"`);
      res.end(page(['A']));
    };
    expect(unwrap(await source().fetch(feed())).stoppedEarly).toMatchObject({ detail: 'pagination loops' });

    let n = 0;
    handler = (_req, res, b) => {
      n++;
      res.setHeader('link', `<${b}/locations?n=${n}>; rel="next"`);
      res.end(page([`E${n}`]));
    };
    const capped = unwrap(await source({ maxPages: 3 }).fetch(feed()));
    expect(capped.stoppedEarly).toMatchObject({ kind: 'TooLarge', detail: 'more than 3 pages' });
    expect(capped.content.reports).toHaveLength(3);
  });

  it('does not follow redirects, and reports an unreachable feed as a network failure', async () => {
    handler = (_req, res, b) => {
      res.statusCode = 302;
      res.setHeader('location', `${b}/elsewhere`);
      res.end();
    };
    const redirected = await source().fetch(feed());
    expect(!redirected.ok && redirected.error.kind).toBe('Network');

    const closed = await source().fetch({ ...feed(), url: 'http://127.0.0.1:1/locations' });
    expect(!closed.ok && closed.error.kind).toBe('Network');
  });

  it('times out a feed that never answers', async () => {
    handler = () => undefined;
    const got = await source({ timeoutMs: 200 }).fetch(feed());
    expect(!got.ok && got.error.kind).toBe('Timeout');
  });

  it('pauses between pages, longer for a feed that asks for it', async () => {
    handler = (req, res, b) => {
      if (!(req.url ?? '').includes('p=2')) res.setHeader('link', `<${b}/locations?p=2>; rel="next"`);
      res.end(page(['A']));
    };
    const pauses: number[] = [];
    unwrap(
      await createHttpFeedSource({
        pageDelayMs: 250,
        sleep: async (ms) => {
          pauses.push(ms);
        },
      }).fetch(feed()),
    );
    expect(pauses).toEqual([250]);
    pauses.length = 0;
    unwrap(
      await createHttpFeedSource({
        sleep: async (ms) => {
          pauses.push(ms);
        },
      }).fetch({ ...feed(), pageDelayMs: 3_000 }),
    );
    expect(pauses).toEqual([3_000]);
  });
});

describe('Retry-After', () => {
  it('reads seconds or an HTTP date', () => {
    const now = Date.parse('2026-12-22T12:00:00Z');
    expect(retryAfterMs('30', now)).toBe(30_000);
    expect(retryAfterMs('Tue, 22 Dec 2026 12:05:00 GMT', now)).toBe(300_000);
    expect(retryAfterMs('Tue, 22 Dec 2026 11:00:00 GMT', now)).toBe(0);
    expect(retryAfterMs('soon', now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
  });
});
