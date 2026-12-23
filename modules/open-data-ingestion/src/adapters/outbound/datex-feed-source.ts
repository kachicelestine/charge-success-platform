import { err, ok, type Result } from '@csp/shared-kernel';
import type {
  FeedDefinition,
  FeedSource,
  FetchedFeed,
  FetchFailure,
  FetchProblem,
  RawPage,
} from '../../application/ports/feed-source.ts';
import {
  type AfirTable,
  joinAfir,
  readStatusPublication,
  readTablePublication,
} from './datex/translate-afir.ts';
import { DEFAULT_HTTP_OPTIONS, type HttpFeedSourceOptions } from './http-feed-source.ts';
import { type Missed, parseJson, receive, send } from './http-get.ts';

/** The table a feed's polls are using: when it was read, the response itself, and what it says. */
type TableInUse = { readonly readAt: number; readonly page: RawPage; readonly table: AfirTable };

export type DatexFeedSource = FeedSource & {
  /** When the table a feed's polls use was requested (epoch ms), or null; for tests and diagnostics. */
  tableReadAt(feedId: string): number | null;
};

const isoOf = (ms: number): string => new Date(ms).toISOString();

/**
 * Reads a DATEX II AFIR feed over HTTP: the status publication on every poll, and the table
 * publication only when the one in use is older than the feed's `tableRefreshSeconds` (ADR 0017).
 * The access points regenerate both documents every minute, so their ETags change every minute
 * and revalidation saves nothing; the static table is read less often instead, as AFIR allows
 * static data to lag a change by up to 24 hours.
 *
 * Between reads, each poll lists the table it used as a reused page, so the log still names every
 * body a poll's facts came from. A table that fails to load, or is marked incomplete, is not taken
 * up: polls keep the last good one (or describe nothing yet), say so as a partial poll, and try the
 * table again next time.
 */
export const createDatexFeedSource = (options: Partial<HttpFeedSourceOptions> = {}): DatexFeedSource => {
  const o: HttpFeedSourceOptions = { ...DEFAULT_HTTP_OPTIONS, ...options };
  const tables = new Map<string, TableInUse>();

  type GotJson = { readonly ok: true; readonly page: RawPage; readonly json: unknown };
  const getJson = async (
    url: string,
    headers: Record<string, string>,
    cap: number,
  ): Promise<GotJson | Missed> => {
    const sent = await send(url, headers, o);
    if (!sent.ok) return { ok: false, page: null, failure: sent.failure };
    const got = await receive(url, sent.res, cap, o);
    if (!got.ok) return got;
    const json = parseJson(got.page.body);
    if (json === null)
      return {
        ok: false,
        page: got.page,
        failure: { kind: 'NotJson', detail: 'body is not UTF-8 JSON', retryAfterMs: null },
      };
    return { ok: true, page: got.page, json: json.value };
  };

  return {
    tableReadAt: (feedId) => tables.get(feedId)?.readAt ?? null,

    async fetch(feed: FeedDefinition): Promise<Result<FetchedFeed, FetchFailure>> {
      const format = feed.format;
      if (format.kind !== 'DatexAfir')
        throw new Error(`feed ${feed.id} is ${format.kind}, not DATEX II: it was routed to the wrong source`);
      const headers: Record<string, string> = {
        'user-agent': o.userAgent,
        accept: 'application/json',
        // The access points refuse an uncompressed transfer (HTTP 406); fetch decodes the body.
        'accept-encoding': 'gzip',
      };
      if (feed.clientNameHeader !== undefined) headers[feed.clientNameHeader.toLowerCase()] = o.userAgent;
      const pages: RawPage[] = [];
      const capLeft = (): number =>
        Math.min(o.maxPageBytes, o.maxPollBytes - pages.reduce((n, p) => n + p.body.byteLength, 0));

      const status = await getJson(feed.url, headers, capLeft());
      if (!status.ok) return err({ ...status.failure, pages: status.page === null ? [] : [status.page] });
      pages.push(status.page);
      const statuses = readStatusPublication(status.json);
      if (!statuses.ok)
        return err({ kind: 'NotDatex', detail: statuses.error.detail, retryAfterMs: null, pages });

      let inUse = tables.get(feed.id);
      let tableProblem: FetchProblem | null = null;
      let readNow = false;
      if (inUse === undefined || o.now() - inUse.readAt >= format.tableRefreshSeconds * 1_000) {
        const pause = feed.pageDelayMs ?? o.pageDelayMs;
        if (pause > 0) await o.sleep(pause);
        const readAt = o.now();
        const got = await getJson(format.tableUrl, headers, capLeft());
        if (got.page !== null) pages.push(got.page);
        if (!got.ok) tableProblem = got.failure;
        else {
          const table = readTablePublication(got.json);
          if (!table.ok) tableProblem = { kind: 'NotDatex', detail: table.error.detail, retryAfterMs: null };
          else if (table.value.incomplete)
            tableProblem = {
              kind: 'Incomplete',
              detail: 'marked incomplete (completedPaylod false)',
              retryAfterMs: null,
            };
          else {
            inUse = { readAt, page: got.page, table: table.value };
            tables.set(feed.id, inUse);
            readNow = true;
          }
        }
      }
      if (inUse !== undefined && !readNow) pages.push({ ...inUse.page, reused: true });

      const tableFailure: FetchProblem | null =
        tableProblem === null
          ? null
          : {
              ...tableProblem,
              detail: `table publication: ${tableProblem.detail}; ${
                inUse === undefined
                  ? 'no table yet, so charging points are undescribed'
                  : `descriptions from the table read at ${isoOf(inUse.readAt)}`
              }`,
            };
      // An incomplete status publication decides the kind; a failed table still adds its reason, and
      // its Retry-After, so the next poll waits as long as the server asked.
      const stoppedEarly: FetchProblem | null = statuses.value.incomplete
        ? {
            kind: 'Incomplete',
            detail: `status publication marked incomplete (completedPaylod false)${
              tableFailure === null ? '' : `; ${tableFailure.detail}`
            }`,
            retryAfterMs: tableFailure?.retryAfterMs ?? null,
          }
        : tableFailure;
      return ok({ pages, content: joinAfir(statuses.value, inUse?.table ?? null), stoppedEarly });
    },
  };
};
