import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type FeedDefinition, type FeedFormat, FeedId } from '@csp/open-data-ingestion';
import { ConfigError, readConfig } from '@csp/platform';

const committed = (name: string): string => fileURLToPath(new URL(`../feeds/${name}`, import.meta.url));
/** The committed catalogues, one per regulation: UK OCPI open data and EU AFIR DATEX II. */
const DEFAULT_CATALOGUES = [committed('uk.json'), committed('eu.json')].join(',');

export const loadConfig = (env: NodeJS.ProcessEnv = process.env) =>
  readConfig((e) => {
    // One catalogue file became a list when the EU catalogue arrived: an old setting must not be ignored.
    e.retired('FEEDS_FILE', 'FEEDS_FILES (comma-separated paths)');
    return {
      opsPort: e.int('OPS_PORT', 9467),
      dataDir: e.str('DATA_DIR', '/var/lib/csp/open-data'),
      /** Catalogue files, comma-separated; a feed ID must be unique across all of them. */
      catalogues: e.list('FEEDS_FILES', DEFAULT_CATALOGUES),
      /** Feed IDs to poll; empty means every feed in the catalogues. */
      only: e.list('FEEDS', ''),
      /** The longest a fresh start waits before its first poll, to stagger feeds. */
      startSpreadMs: e.int('START_SPREAD_MS', 60_000),
      /** Where to publish status-observations.v1; empty means collect only (the log keeps everything). */
      kafkaBrokers: e.list('KAFKA_BROKERS', ''),
      kafkaPartitions: e.int('KAFKA_PARTITIONS', 6),
      kafkaReplicationFactor: e.int('KAFKA_REPLICATION_FACTOR', 1),
    };
  }, env);

const MIN_INTERVAL_SECONDS = 60;

/** How each format is named in a catalogue. */
const FORMATS: Readonly<Record<string, FeedFormat['kind']>> = {
  'ocpi-2.2.1-locations': 'OcpiLocations',
  'datex2-3.7-afir': 'DatexAfir',
};

/**
 * An HTTP field name (RFC 9110 §5.6.2), and not one the collector sets, one that would change how
 * the request is framed or answered (conditional, range, upgrade and transfer fields), or a credential.
 */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const RESERVED_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'authorization',
  'connection',
  'content-length',
  'cookie',
  'expect',
  'host',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
  'keep-alive',
  'proxy-authorization',
  'range',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const wholeAtLeast = (v: unknown, min: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min;

/** The format part of one entry, or null with its problems recorded. */
const formatOf = (
  f: Record<string, unknown>,
  at: string,
  interval: unknown,
  problems: string[],
): FeedFormat | null => {
  const name = f['format'];
  const kind = typeof name === 'string' && Object.hasOwn(FORMATS, name) ? FORMATS[name] : undefined;
  if (kind === undefined) {
    problems.push(`${at}.format must be one of ${Object.keys(FORMATS).join(', ')}`);
    return null;
  }
  if (kind === 'OcpiLocations') {
    for (const key of ['tableUrl', 'tableRefreshSeconds'])
      if (f[key] !== undefined) problems.push(`${at}.${key} is only for datex2-3.7-afir feeds`);
    return { kind };
  }
  const tableUrl = typeof f['tableUrl'] === 'string' ? URL.parse(f['tableUrl']) : null;
  const refresh = f['tableRefreshSeconds'];
  if (tableUrl?.protocol !== 'https:') problems.push(`${at}.tableUrl must be an https URL`);
  const floor = typeof interval === 'number' ? interval : MIN_INTERVAL_SECONDS;
  if (!wholeAtLeast(refresh, floor))
    problems.push(`${at}.tableRefreshSeconds must be a whole number no smaller than intervalSeconds`);
  return tableUrl?.protocol === 'https:' && wholeAtLeast(refresh, floor)
    ? { kind, tableUrl: tableUrl.toString(), tableRefreshSeconds: refresh }
    : null;
};

/** Reads and checks the feed catalogues at the edge: a bad entry stops the collector at boot. */
export const loadCatalogue = (paths: readonly string[], only: readonly string[]): FeedDefinition[] => {
  const problems: string[] = [];
  const feeds: FeedDefinition[] = [];
  const seen = new Set<string>();
  const paused = new Set<string>();
  for (const path of paths) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      throw new ConfigError(`Feed catalogue ${path} could not be read: ${(e as Error).message}`);
    }
    const entries = isRecord(raw) ? raw['feeds'] : undefined;
    if (!Array.isArray(entries)) throw new ConfigError(`Feed catalogue ${path} has no "feeds" list`);
    for (const [i, entry] of entries.entries()) {
      const at = `${basename(path)} feeds[${i}]`;
      if (!isRecord(entry)) {
        problems.push(`${at} must be an object`);
        continue;
      }
      const f = entry;
      // Checked as a string first: String(undefined) would pass as the feed ID "undefined".
      const id = typeof f['id'] === 'string' ? FeedId.of(f['id']) : null;
      const url = typeof f['url'] === 'string' ? URL.parse(f['url']) : null;
      const interval = f['intervalSeconds'];
      const pageDelay = f['pageDelayMs'];
      const pause = f['paused'];
      const header = f['clientNameHeader'];
      if (!id?.ok) problems.push(`${at}.id must be lower-case letters, digits and dashes`);
      else if (seen.has(id.value)) problems.push(`${at}.id ${id.value} is used twice`);
      if (url?.protocol !== 'https:') problems.push(`${at}.url must be an https URL`);
      if (!wholeAtLeast(interval, MIN_INTERVAL_SECONDS))
        problems.push(`${at}.intervalSeconds must be a whole number of at least ${MIN_INTERVAL_SECONDS}`);
      const format = formatOf(f, at, interval, problems);
      if (pageDelay !== undefined && !wholeAtLeast(pageDelay, 0))
        problems.push(`${at}.pageDelayMs must be a whole number of milliseconds`);
      if (pause !== undefined && (typeof pause !== 'string' || pause.trim() === ''))
        problems.push(`${at}.paused must say why the feed is paused`);
      if (typeof f['source'] !== 'string') problems.push(`${at}.source must cite where the URL is published`);
      if (
        header !== undefined &&
        (typeof header !== 'string' ||
          !HEADER_NAME.test(header) ||
          RESERVED_HEADERS.has(header.toLowerCase()))
      )
        problems.push(`${at}.clientNameHeader must be a header name of its own, not a standard one`);
      if (id?.ok && url && typeof interval === 'number' && format) {
        seen.add(id.value);
        // A paused feed stays in the catalogue with its reason, as a record, and is never polled.
        if (pause !== undefined) {
          paused.add(id.value);
          continue;
        }
        feeds.push({
          id: id.value,
          format,
          url: url.toString(),
          intervalSeconds: interval,
          ...(typeof pageDelay === 'number' ? { pageDelayMs: pageDelay } : {}),
          ...(typeof header === 'string' ? { clientNameHeader: header } : {}),
        });
      }
    }
  }
  for (const want of only)
    if (!seen.has(want)) problems.push(`FEEDS names ${want}, which is not in the catalogue`);
    else if (paused.has(want)) problems.push(`FEEDS names ${want}, which is paused in the catalogue`);
  if (problems.length > 0) throw new ConfigError(`Invalid feed catalogue:\n  - ${problems.join('\n  - ')}`);
  return only.length === 0 ? feeds : feeds.filter((f) => only.includes(f.id));
};
