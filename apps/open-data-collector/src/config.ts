import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type FeedDefinition, FeedId } from '@csp/open-data-ingestion';
import { ConfigError, readConfig } from '@csp/platform';

const DEFAULT_CATALOGUE = fileURLToPath(new URL('../feeds/uk.json', import.meta.url));

export const loadConfig = (env: NodeJS.ProcessEnv = process.env) =>
  readConfig(
    (e) => ({
      opsPort: e.int('OPS_PORT', 9467),
      dataDir: e.str('DATA_DIR', '/var/lib/csp/open-data'),
      catalogue: e.str('FEEDS_FILE', DEFAULT_CATALOGUE),
      /** Feed IDs to poll; empty means every feed in the catalogue. */
      only: e.list('FEEDS', ''),
      /** The longest a fresh start waits before its first poll, to stagger feeds. */
      startSpreadMs: e.int('START_SPREAD_MS', 60_000),
      /** Where to publish status-observations.v1; empty means collect only (the log keeps everything). */
      kafkaBrokers: e.list('KAFKA_BROKERS', ''),
      kafkaPartitions: e.int('KAFKA_PARTITIONS', 6),
      kafkaReplicationFactor: e.int('KAFKA_REPLICATION_FACTOR', 1),
    }),
    env,
  );

const MIN_INTERVAL_SECONDS = 60;

/** Reads and checks the feed catalogue at the edge: a bad entry stops the collector at boot. */
export const loadCatalogue = (path: string, only: readonly string[]): FeedDefinition[] => {
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(`Feed catalogue ${path} could not be read: ${(e as Error).message}`);
  }
  const entries = (raw as { feeds?: unknown }).feeds;
  if (!Array.isArray(entries)) throw new ConfigError(`Feed catalogue ${path} has no "feeds" list`);
  const feeds: FeedDefinition[] = [];
  const seen = new Set<string>();
  const paused = new Set<string>();
  for (const [i, entry] of entries.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      problems.push(`feeds[${i}] must be an object`);
      continue;
    }
    const f = entry as Record<string, unknown>;
    // Checked as a string first: String(undefined) would pass as the feed ID "undefined".
    const id = typeof f['id'] === 'string' ? FeedId.of(f['id']) : null;
    const url = typeof f['url'] === 'string' ? URL.parse(f['url']) : null;
    const interval = f['intervalSeconds'];
    const pageDelay = f['pageDelayMs'];
    const pause = f['paused'];
    if (!id?.ok) problems.push(`feeds[${i}].id must be lower-case letters, digits and dashes`);
    else if (seen.has(id.value)) problems.push(`feeds[${i}].id ${id.value} is used twice`);
    if (url?.protocol !== 'https:') problems.push(`feeds[${i}].url must be an https URL`);
    if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < MIN_INTERVAL_SECONDS)
      problems.push(`feeds[${i}].intervalSeconds must be a whole number of at least ${MIN_INTERVAL_SECONDS}`);
    if (
      pageDelay !== undefined &&
      (typeof pageDelay !== 'number' || !Number.isInteger(pageDelay) || pageDelay < 0)
    )
      problems.push(`feeds[${i}].pageDelayMs must be a whole number of milliseconds`);
    if (pause !== undefined && (typeof pause !== 'string' || pause.trim() === ''))
      problems.push(`feeds[${i}].paused must say why the feed is paused`);
    if (typeof f['source'] !== 'string')
      problems.push(`feeds[${i}].source must cite where the URL is published`);
    if (id?.ok && url && typeof interval === 'number') {
      seen.add(id.value);
      // A paused feed stays in the catalogue with its reason, as a record, and is never polled.
      if (pause !== undefined) {
        paused.add(id.value);
        continue;
      }
      feeds.push({
        id: id.value,
        format: { kind: 'OcpiLocations' },
        url: url.toString(),
        intervalSeconds: interval,
        ...(typeof pageDelay === 'number' ? { pageDelayMs: pageDelay } : {}),
      });
    }
  }
  for (const want of only)
    if (!seen.has(want)) problems.push(`FEEDS names ${want}, which is not in the catalogue`);
    else if (paused.has(want)) problems.push(`FEEDS names ${want}, which is paused in the catalogue`);
  if (problems.length > 0)
    throw new ConfigError(`Invalid feed catalogue ${path}:\n  - ${problems.join('\n  - ')}`);
  return only.length === 0 ? feeds : feeds.filter((f) => only.includes(f.id));
};
