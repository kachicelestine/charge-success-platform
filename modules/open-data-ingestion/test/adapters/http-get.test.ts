import { describe, expect, it } from 'vitest';
import { type HttpGetOptions, receive, send, unreached } from '../../src/adapters/outbound/http-get.ts';

const NOW = Date.parse('2026-12-23T00:00:00Z');
const o: HttpGetOptions = { timeoutMs: 1_000, fetch: globalThis.fetch, now: () => NOW };
const URL_ = 'https://feed.example/statuses';
const CAP = 100;

/** A body that sends one byte and then breaks off, like a dropped connection. */
const brokenBody = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([1]));
      c.error(new Error('socket hang up'));
    },
  });

const coded = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
const fetchFailed = (cause: unknown) => new TypeError('fetch failed', { cause });

describe('sending a request', () => {
  it('tells a request that never left this machine from one the network lost on the way', async () => {
    expect(unreached(fetchFailed(coded('ENOTFOUND')))).toBe(true);
    expect(unreached(fetchFailed(coded('EAI_AGAIN')))).toBe(true);
    // Several addresses tried: unreached only if every one of them was.
    expect(unreached(fetchFailed(new AggregateError([coded('ENETUNREACH'), coded('ENETDOWN')])))).toBe(true);
    expect(unreached(fetchFailed(new AggregateError([coded('ENETUNREACH'), coded('ECONNREFUSED')])))).toBe(
      false,
    );
    expect(unreached(fetchFailed(new AggregateError([])))).toBe(false);
    expect(unreached(fetchFailed(coded('ECONNRESET')))).toBe(false);
    expect(unreached(fetchFailed('no cause'))).toBe(false);
    expect(unreached(new Error('plain'))).toBe(false);

    const failing = (e: unknown): HttpGetOptions => ({ ...o, fetch: async () => Promise.reject(e) });
    expect(await send(URL_, {}, failing(fetchFailed(coded('ENOTFOUND'))))).toMatchObject({
      ok: false,
      failure: { kind: 'Unreachable', detail: 'fetch failed: connect ENOTFOUND', retryAfterMs: null },
    });
    expect(await send(URL_, {}, failing(fetchFailed(coded('ECONNRESET'))))).toMatchObject({
      ok: false,
      failure: { kind: 'Network' },
    });
  });
});

describe('receiving a response', () => {
  it('keeps a rate limit and its Retry-After even when the body is too large or breaks off', async () => {
    const big = await receive(
      URL_,
      new Response('x'.repeat(CAP + 1), { status: 429, headers: { 'retry-after': '120' } }),
      CAP,
      o,
    );
    expect(big).toEqual({
      ok: false,
      page: null,
      failure: { kind: 'RateLimited', detail: `HTTP 429; body over ${CAP} bytes`, retryAfterMs: 120_000 },
    });

    const broken = await receive(
      URL_,
      new Response(brokenBody(), {
        status: 503,
        headers: { 'retry-after': 'Wed, 23 Dec 2026 00:05:00 GMT' },
      }),
      CAP,
      o,
    );
    expect(broken).toEqual({
      ok: false,
      page: null,
      failure: {
        kind: 'RateLimited',
        detail: 'HTTP 503; body broke off: socket hang up',
        retryAfterMs: 300_000,
      },
    });
  });

  it('keeps the body of a rate limit that reads in full, as evidence', async () => {
    const got = await receive(URL_, new Response('busy', { status: 503 }), CAP, o);
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.failure).toEqual({ kind: 'RateLimited', detail: 'HTTP 503', retryAfterMs: null });
    expect(new TextDecoder().decode(got.page?.body)).toBe('busy');
  });

  it('reports any other oversized or broken body as such, with no wait to honour', async () => {
    expect(await receive(URL_, new Response('x'.repeat(CAP + 1)), CAP, o)).toEqual({
      ok: false,
      page: null,
      failure: { kind: 'TooLarge', detail: `page over ${CAP} bytes`, retryAfterMs: null },
    });
    expect(await receive(URL_, new Response(brokenBody(), { status: 500 }), CAP, o)).toEqual({
      ok: false,
      page: null,
      failure: { kind: 'Network', detail: 'socket hang up', retryAfterMs: null },
    });
  });
});
