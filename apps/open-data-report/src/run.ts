import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyStatusObservations,
  createStatusObservationsBatchHandler,
  InMemoryStatusTimeStore,
  STATUS_TIME_POLICY_V1,
  statusTimeQueries,
} from '@csp/charger-health';
import {
  createHmacFeedLabeler,
  type DataQualitySource,
  type FeedInScope,
  type OpenDataReport,
  openDataReport,
  type Region,
  renderOpenDataReportMarkdown,
  type SourceNotice,
  type StatusTimeSource,
} from '@csp/compliance';
import { createContractValidator } from '@csp/event-contracts';
import {
  createFileFeedLog,
  type FeedEvent,
  FeedId,
  type FeedLog,
  summariseDataQuality,
  toStatusObservation,
} from '@csp/open-data-ingestion';
import { ConfigError } from '@csp/platform';
import type { Instant } from '@csp/shared-kernel';

export type ReportJob = {
  /** The collector's data folder: the log is read from `<dataDir>/log`, never written. */
  readonly dataDir: string;
  /** Catalogue files by region: the region is the law a feed publishes under. */
  readonly catalogues: Readonly<Record<Region, string>>;
  readonly from: Instant;
  readonly to: Instant;
  readonly outDir: string;
  readonly labelKey: string;
};

type CatalogueFeed = FeedInScope & { readonly intervalMs: number | undefined };

/** What this report does to a source's data, by the format the catalogue says it publishes. */
const CHANGES: Readonly<Record<string, string>> = {
  'datex2-3.7-afir':
    "charging points of 50 kW and above only; DATEX II statuses translated to OCPI's words; " +
    'aggregated per feed into shares of the window under a keyed label.',
};

/**
 * The feeds a catalogue lists, paused ones too: a paused feed's earlier polls still count. The
 * interval says when a backoff ended; the collector checked the catalogue when it polled. A feed
 * whose licence asks for attribution carries its notice into the report (ADR 0017 decision 8).
 */
const feedsIn = async (path: string, region: Region): Promise<CatalogueFeed[]> => {
  const raw = JSON.parse(await readFile(path, 'utf8')) as { feeds?: unknown };
  if (!Array.isArray(raw.feeds)) throw new ConfigError(`Feed catalogue ${path} has no "feeds" list`);
  return raw.feeds.map(
    (
      f: {
        id?: unknown;
        intervalSeconds?: unknown;
        attribution?: unknown;
        licence?: unknown;
        format?: unknown;
      },
      i,
    ) => {
      const id = typeof f.id === 'string' ? FeedId.of(f.id) : null;
      if (!id?.ok) throw new ConfigError(`Feed catalogue ${path} feeds[${i}].id is not a feed ID`);
      const s = f.intervalSeconds;
      let notice: SourceNotice | undefined;
      if (typeof f.attribution === 'string') {
        if (typeof f.licence !== 'string')
          throw new ConfigError(`Feed catalogue ${path} feeds[${i}] has an attribution but no licence`);
        notice = {
          attribution: f.attribution,
          licence: f.licence,
          changes:
            (typeof f.format === 'string' ? CHANGES[f.format] : undefined) ??
            'aggregated per feed into shares of the window under a keyed label.',
        };
      }
      return {
        feedId: id.value,
        region,
        intervalMs: typeof s === 'number' && s > 0 ? s * 1_000 : undefined,
        ...(notice ? { notice } : {}),
      };
    },
  );
};

const SPECS_DIR = fileURLToPath(new URL('../../../docs/specs/', import.meta.url));

/** The Markdown's links to the specs, relative to wherever the report is written. */
export const specsLinkFrom = (outDir: string): string => {
  const rel = relative(resolve(outDir), SPECS_DIR).split(sep).join('/');
  return rel === '' ? './' : `${rel}/`;
};

const BATCH = 5_000;

/**
 * Wiring only: each feed's facts go to charger-health as status-observations.v1 records, exactly as
 * the pipeline consumes them, and to open-data-ingestion's data-quality query; compliance reads both.
 */
export const replayLog = async (log: FeedLog, feeds: readonly CatalogueFeed[]) => {
  const store = new InMemoryStatusTimeStore();
  let invalid = 0;
  let gaps = 0;
  const handle = createStatusObservationsBatchHandler({
    apply: applyStatusObservations({ uow: store, policy: STATUS_TIME_POLICY_V1 }),
    contracts: createContractValidator(),
    onInvalid: () => invalid++,
    onGaps: (_feed, n) => {
      gaps += n;
    },
  });
  const facts = new Map<string, FeedEvent[]>();
  for (const { feedId } of feeds) {
    const list: FeedEvent[] = [];
    let batch: { key: string; value: string }[] = [];
    for await (const record of log.read(feedId as FeedId)) {
      for (const e of record.events) {
        list.push(e);
        batch.push({ key: feedId, value: JSON.stringify(toStatusObservation(e)) });
      }
      if (batch.length >= BATCH) {
        await handle(batch);
        batch = [];
      }
    }
    if (batch.length > 0) await handle(batch);
    if (list.length > 0) facts.set(feedId, list);
  }
  const statusTime: StatusTimeSource = statusTimeQueries(store);
  const intervals = new Map(feeds.map((f) => [f.feedId, f.intervalMs]));
  const dataQuality: DataQualitySource = {
    dataQuality: async (feedId, window, attemptsFrom) => {
      const events = facts.get(feedId);
      if (events === undefined) return null;
      const intervalMs = intervals.get(feedId);
      return summariseDataQuality(feedId, events, window, {
        attemptsFrom,
        ...(intervalMs === undefined ? {} : { intervalMs }),
      });
    },
  };
  return {
    statusTime,
    dataQuality,
    facts: [...facts.values()].reduce((n, l) => n + l.length, 0),
    invalid,
    gaps,
  };
};

/** Runs the job: reads the log, writes `open-data-report.md` and `.json` to `outDir`. */
export const runReport = async (
  job: ReportJob,
): Promise<{ readonly report: OpenDataReport; readonly facts: number; readonly invalid: number }> => {
  const log = join(job.dataDir, 'log');
  if (!(await stat(log).catch(() => null))?.isDirectory())
    throw new ConfigError(`No collector log at ${log}: --data must be the collector's data folder`);
  const feeds = [...(await feedsIn(job.catalogues.UK, 'UK')), ...(await feedsIn(job.catalogues.EU, 'EU'))];
  const replay = await replayLog(createFileFeedLog(job.dataDir), feeds);
  const result = await openDataReport({
    statusTime: replay.statusTime,
    dataQuality: replay.dataQuality,
    labeler: createHmacFeedLabeler(job.labelKey),
    statusTimePolicy: STATUS_TIME_POLICY_V1,
  })(
    feeds.map(({ feedId, region, notice }) => ({ feedId, region, ...(notice ? { notice } : {}) })),
    { from: job.from, to: job.to },
  );
  if (!result.ok) throw new ConfigError(`The report can't be made: ${result.error.kind}`);
  await mkdir(job.outDir, { recursive: true });
  await writeFile(join(job.outDir, 'open-data-report.json'), `${JSON.stringify(result.value, null, 2)}\n`);
  await writeFile(
    join(job.outDir, 'open-data-report.md'),
    renderOpenDataReportMarkdown(result.value, { specs: specsLinkFrom(job.outDir) }),
  );
  return { report: result.value, facts: replay.facts, invalid: replay.invalid };
};
