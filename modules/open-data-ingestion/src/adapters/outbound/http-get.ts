import type { FetchProblem, RawPage } from '../../application/ports/feed-source.ts';

/**
 * One GET against a feed, shared by every format: no redirects, a timeout, a body read only up to
 * a cap, and HTTP failures turned into the same `FetchProblem` kinds whatever the format.
 */

export type HttpGetOptions = {
  readonly timeoutMs: number;
  readonly fetch: typeof globalThis.fetch;
  readonly now: () => number;
};

/** A response whose body is still unread, or why none came. */
export type Sent =
  { readonly ok: true; readonly res: Response } | { readonly ok: false; readonly failure: FetchProblem };

/** Why a GET came to nothing usable, with whatever body did arrive: a failure is evidence too. */
export type Missed = { readonly ok: false; readonly failure: FetchProblem; readonly page: RawPage | null };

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

const timedOut = (e: unknown): boolean =>
  e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');

/** Error codes that mean the request never reached the server: no DNS answer, or no route out. */
const UNREACHED = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN']);
const codeOf = (x: unknown): string | undefined =>
  typeof x === 'object' && x !== null && 'code' in x && typeof x.code === 'string' ? x.code : undefined;

/**
 * True when a failed fetch never reached the server. fetch wraps the cause; trying several
 * addresses wraps one cause per address, and every one of them must be unreached.
 */
export const unreached = (e: unknown): boolean => {
  const cause = e instanceof Error ? e.cause : undefined;
  const errors =
    typeof cause === 'object' && cause !== null && 'errors' in cause && Array.isArray(cause.errors)
      ? (cause.errors as unknown[])
      : [cause];
  return errors.length > 0 && errors.every((x) => UNREACHED.has(codeOf(x) ?? ''));
};

export const tooLarge = (cap: number): Missed => ({
  ok: false,
  page: null,
  failure: { kind: 'TooLarge', detail: `page over ${cap} bytes`, retryAfterMs: null },
});

/** Sends the request. A feed that redirects has moved: that is a catalogue change, not a hop to follow. */
export const send = async (
  url: string,
  headers: Record<string, string>,
  o: HttpGetOptions,
): Promise<Sent> => {
  try {
    return {
      ok: true,
      res: await o.fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs) }),
    };
  } catch (e) {
    return {
      ok: false,
      failure: timedOut(e)
        ? { kind: 'Timeout', detail: `no response within ${o.timeoutMs} ms`, retryAfterMs: null }
        : { kind: unreached(e) ? 'Unreachable' : 'Network', detail: describeError(e), retryAfterMs: null },
    };
  }
};

/**
 * Reads the body, up to `cap` bytes, and accepts only a 200. 429 and 503 are rate limits, with any
 * Retry-After. The status and header are read before the body, so a rate limit stays one, and the
 * wait it asks for is kept, even when its body is too large or breaks off.
 */
export const receive = async (
  url: string,
  res: Response,
  cap: number,
  o: HttpGetOptions,
): Promise<{ readonly ok: true; readonly page: RawPage } | Missed> => {
  const limited = res.status === 429 || res.status === 503;
  const rateLimit = (note = ''): Missed['failure'] => ({
    kind: 'RateLimited',
    detail: `HTTP ${res.status}${note}`,
    retryAfterMs: retryAfterMs(res.headers.get('retry-after'), o.now()),
  });
  let body: Uint8Array | null;
  try {
    body = await readCapped(res, cap);
  } catch (e) {
    return {
      ok: false,
      page: null,
      failure: limited
        ? rateLimit(`; body broke off: ${describeError(e)}`)
        : { kind: timedOut(e) ? 'Timeout' : 'Network', detail: describeError(e), retryAfterMs: null },
    };
  }
  if (body === null)
    return limited
      ? { ok: false, page: null, failure: rateLimit(`; body over ${cap} bytes`) }
      : tooLarge(cap);
  const page: RawPage = { url, httpStatus: res.status, notModified: false, body };
  if (limited) return { ok: false, page, failure: rateLimit() };
  if (res.status !== 200)
    return { ok: false, page, failure: { kind: 'Http', detail: `HTTP ${res.status}`, retryAfterMs: null } };
  return { ok: true, page };
};

/** UTF-8 JSON, or null: a body that isn't is reported as `NotJson`, never half-read. */
export const parseJson = (body: Uint8Array): { readonly value: unknown } | null => {
  try {
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) };
  } catch {
    return null;
  }
};
