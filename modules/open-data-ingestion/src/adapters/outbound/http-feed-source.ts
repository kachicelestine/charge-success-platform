import { err, ok, type Result } from '@csp/shared-kernel';
import type {
  FeedDefinition,
  FeedSource,
  FetchedFeed,
  FetchFailure,
  FetchProblem,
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

/**
 * One feed's ETag cache, least recently used first. It is bounded like a single poll (at most
 * `maxPages` entries and `maxPollBytes` bytes), and a complete poll drops every page it didn't
 * visit, so a feed whose page URLs change each poll can't grow it without limit.
 */
class PageCache {
  private readonly entries = new Map<string, CachedPage>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  constructor(maxEntries: number, maxBytes: number) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }
  get(url: string): CachedPage | undefined {
    const hit = this.entries.get(url);
    if (hit) {
      this.entries.delete(url);
      this.entries.set(url, hit);
    }
    return hit;
  }
  set(url: string, page: CachedPage): void {
    this.delete(url);
    this.entries.set(url, page);
    this.bytes += page.body.byteLength;
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.delete(oldest);
    }
  }
  delete(url: string): void {
    const gone = this.entries.get(url);
    if (!gone) return;
    this.entries.delete(url);
    this.bytes -= gone.body.byteLength;
  }
  keepOnly(urls: ReadonlySet<string>): void {
    for (const url of [...this.entries.keys()]) if (!urls.has(url)) this.delete(url);
  }
  get size(): { readonly entries: number; readonly bytes: number } {
    return { entries: this.entries.size, bytes: this.bytes };
  }
}

type Got = { readonly ok: true; readonly page: RawPage; readonly next: Result<string | null, string> };
type Missed = { readonly ok: false; readonly failure: FetchProblem; readonly page: RawPage | null };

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

export type HttpFeedSource = FeedSource & {
  /** Size of one feed's ETag cache, for tests and diagnostics. */
  cacheSize(feedId: string): { readonly entries: number; readonly bytes: number };
};

/**
 * Reads an OCPI Locations feed over HTTP: every page in order, following `Link: rel="next"` on the
 * feed's own origin only, with a timeout per page and caps on pages and bytes. Each page is
 * revalidated with its ETag, so an unchanged page costs the operator a 304, not a body.
 */
export const createHttpFeedSource = (options: Partial<HttpFeedSourceOptions> = {}): HttpFeedSource => {
  const o: HttpFeedSourceOptions = { ...DEFAULT_HTTP_OPTIONS, ...options };
  const caches = new Map<string, PageCache>();
  const tooLarge = (cap: number): Missed => ({
    ok: false,
    page: null,
    failure: { kind: 'TooLarge', detail: `page over ${cap} bytes`, retryAfterMs: null },
  });

  const getPage = async (url: string, cache: PageCache, cap: number): Promise<Got | Missed> => {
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
      // A cached body counts against the poll like a fresh one.
      if (cached.body.byteLength > cap) return tooLarge(cap);
      return {
        ok: true,
        page: { url, httpStatus: 304, notModified: true, body: cached.body },
        next: ok(cached.next),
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
    if (body === null) return tooLarge(cap);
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
    if (etag && next.ok) cache.set(url, { etag, body, next: next.value });
    else cache.delete(url);
    return { ok: true, page, next };
  };

  return {
    cacheSize: (feedId) => caches.get(feedId)?.size ?? { entries: 0, bytes: 0 },

    async fetch(feed: FeedDefinition): Promise<Result<FetchedFeed, FetchFailure>> {
      if (feed.format.kind !== 'OcpiLocations')
        throw new Error(
          `feed ${feed.id} is ${feed.format.kind}, not OCPI: it was routed to the wrong source`,
        );
      let cache = caches.get(feed.id);
      if (!cache) {
        cache = new PageCache(o.maxPages, o.maxPollBytes);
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
      const stop = (f: FetchProblem): Result<FetchedFeed, FetchFailure> =>
        translatedPages === 0
          ? err({ ...f, pages })
          : ok({ pages, content: { reports, rejected, nonStandardEnvelope }, stoppedEarly: f });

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
        // A loop, not push(...list): a page can hold more records than a call can take arguments.
        for (const r of translated.value.reports) reports.push(r);
        for (const r of translated.value.rejected) rejected.push(r);
        nonStandardEnvelope ??= translated.value.nonStandardEnvelope;
        if (!got.next.ok) return stop({ kind: 'NotLocations', detail: got.next.error, retryAfterMs: null });
        url = got.next.value;
      }
      cache.keepOnly(visited);
      return ok({ pages, content: { reports, rejected, nonStandardEnvelope }, stoppedEarly: null });
    },
  };
};
