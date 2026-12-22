import { err, ok, type Result } from '@csp/shared-kernel';
import type {
  FeedDefinition,
  FeedSource,
  FetchedFeed,
  FetchFailure,
  RawPage,
} from '../../application/ports/feed-source.ts';
import type { EvseReport, RejectedRecord } from '../../domain/feed-snapshot.ts';
import { nextLink, translateLocationsPage } from './ocpi/translate-locations.ts';

export type HttpFeedSourceOptions = {
  /** Generic on purpose: names the software, not a person or a repository. */
  readonly userAgent: string;
  readonly timeoutMs: number;
  readonly maxPages: number;
  readonly maxPageBytes: number;
  readonly maxPollBytes: number;
  /** Pause between pages of one feed, so a paginated feed is never hammered. */
  readonly pageDelayMs: number;
  readonly fetch: typeof globalThis.fetch;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
};

export const DEFAULT_HTTP_OPTIONS: HttpFeedSourceOptions = {
  userAgent: 'csp-open-data-collector/0.1',
  // One feed took 39 s to send 2 MB on its first live poll; a page gets twice that before it fails.
  timeoutMs: 120_000,
  maxPages: 400,
  maxPageBytes: 16 * 1024 * 1024,
  maxPollBytes: 96 * 1024 * 1024,
  pageDelayMs: 250,
  fetch: (input, init) => globalThis.fetch(input, init),
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

/** What a 304 needs to stand in for the page: its body and where it pointed next. */
type CachedPage = { readonly etag: string; readonly body: Uint8Array; readonly next: string | null };

type Failure = Omit<FetchFailure, 'pages'>;
type Got = { readonly ok: true; readonly page: RawPage; readonly next: string | null };
type Missed = { readonly ok: false; readonly failure: Failure; readonly page: RawPage | null };

/** Retry-After is either seconds or an HTTP date (RFC 9110 §10.2.3). */
export const retryAfterMs = (header: string | null, now: number): number | null => {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
};

/** Reads a body but stops at `cap` bytes, so a hostile or broken server can't exhaust memory. */
const readCapped = async (res: Response, cap: number): Promise<Uint8Array | null> => {
  const declared = Number(res.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
};

const describeError = (e: unknown): string => {
  const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : '';
  return `${e instanceof Error ? e.message : String(e)}${cause}`.slice(0, 300);
};

/**
 * Reads an OCPI Locations feed over HTTP: every page in order, following `Link: rel="next"` on the
 * feed's own origin only, with a timeout per page and caps on pages and bytes. Each page is
 * revalidated with its ETag, so an unchanged page costs the operator a 304, not a body.
 */
export const createHttpFeedSource = (options: Partial<HttpFeedSourceOptions> = {}): FeedSource => {
  const o: HttpFeedSourceOptions = { ...DEFAULT_HTTP_OPTIONS, ...options };
  const caches = new Map<string, Map<string, CachedPage>>();

  const getPage = async (url: string, cache: Map<string, CachedPage>, cap: number): Promise<Got | Missed> => {
    const headers: Record<string, string> = { 'user-agent': o.userAgent, accept: 'application/json' };
    const cached = cache.get(url);
    if (cached) headers['if-none-match'] = cached.etag;
    let res: Response;
    try {
      res = await o.fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs) });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return {
        ok: false,
        page: null,
        failure: timedOut
          ? { kind: 'Timeout', detail: `no response within ${o.timeoutMs} ms`, retryAfterMs: null }
          : { kind: 'Network', detail: describeError(e), retryAfterMs: null },
      };
    }
    if (res.status === 304 && cached) {
      await res.body?.cancel();
      return {
        ok: true,
        page: { url, httpStatus: 304, notModified: true, body: cached.body },
        next: cached.next,
      };
    }
    let body: Uint8Array | null;
    try {
      body = await readCapped(res, cap);
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return {
        ok: false,
        page: null,
        failure: { kind: timedOut ? 'Timeout' : 'Network', detail: describeError(e), retryAfterMs: null },
      };
    }
    if (body === null)
      return {
        ok: false,
        page: null,
        failure: { kind: 'TooLarge', detail: `page over ${cap} bytes`, retryAfterMs: null },
      };
    const page: RawPage = { url, httpStatus: res.status, notModified: false, body };
    if (res.status === 429 || res.status === 503)
      return {
        ok: false,
        page,
        failure: {
          kind: 'RateLimited',
          detail: `HTTP ${res.status}`,
          retryAfterMs: retryAfterMs(res.headers.get('retry-after'), o.now()),
        },
      };
    if (res.status !== 200)
      return { ok: false, page, failure: { kind: 'Http', detail: `HTTP ${res.status}`, retryAfterMs: null } };
    const next = nextLink(res.headers.get('link'), url);
    const etag = res.headers.get('etag');
    if (etag) cache.set(url, { etag, body, next });
    else cache.delete(url);
    return { ok: true, page, next };
  };

  return {
    async fetch(feed: FeedDefinition): Promise<Result<FetchedFeed, FetchFailure>> {
      let cache = caches.get(feed.id);
      if (!cache) {
        cache = new Map();
        caches.set(feed.id, cache);
      }
      const origin = new URL(feed.url).origin;
      const pages: RawPage[] = [];
      const reports: EvseReport[] = [];
      const rejected: RejectedRecord[] = [];
      const visited = new Set<string>();
      let nonStandardEnvelope: string | null = null;
      let bytes = 0;
      let translatedPages = 0;

      // A failure on the first page means we saw nothing. On a later page, we saw part of the feed.
      const stop = (f: Failure): Result<FetchedFeed, FetchFailure> =>
        translatedPages === 0
          ? err({ ...f, pages })
          : ok({
              pages,
              content: { reports, rejected, nonStandardEnvelope },
              stoppedEarly: `${f.kind}: ${f.detail}`,
            });

      let url: string | null = feed.url;
      while (url !== null) {
        if (new URL(url).origin !== origin)
          return stop({ kind: 'NotLocations', detail: 'next page is on another origin', retryAfterMs: null });
        if (visited.has(url))
          return stop({ kind: 'NotLocations', detail: 'pagination loops', retryAfterMs: null });
        if (visited.size >= o.maxPages)
          return stop({ kind: 'TooLarge', detail: `more than ${o.maxPages} pages`, retryAfterMs: null });
        if (bytes >= o.maxPollBytes)
          return stop({ kind: 'TooLarge', detail: `poll over ${o.maxPollBytes} bytes`, retryAfterMs: null });
        const pause = feed.pageDelayMs ?? o.pageDelayMs;
        if (visited.size > 0 && pause > 0) await o.sleep(pause);
        visited.add(url);

        const got = await getPage(url, cache, Math.min(o.maxPageBytes, o.maxPollBytes - bytes));
        if (!got.ok) {
          if (got.page) pages.push(got.page);
          return stop(got.failure);
        }
        pages.push(got.page);
        bytes += got.page.body.byteLength;

        let json: unknown;
        try {
          json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(got.page.body));
        } catch {
          cache.delete(url);
          return stop({
            kind: 'NotJson',
            detail: `page ${visited.size} is not UTF-8 JSON`,
            retryAfterMs: null,
          });
        }
        const translated = translateLocationsPage(json);
        if (!translated.ok) {
          cache.delete(url);
          return stop({ kind: 'NotLocations', detail: translated.error.detail, retryAfterMs: null });
        }
        translatedPages++;
        reports.push(...translated.value.reports);
        rejected.push(...translated.value.rejected);
        nonStandardEnvelope ??= translated.value.nonStandardEnvelope;
        url = got.next;
      }
      return ok({ pages, content: { reports, rejected, nonStandardEnvelope }, stoppedEarly: null });
    },
  };
};
