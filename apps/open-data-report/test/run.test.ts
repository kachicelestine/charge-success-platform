import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createFileFeedLog,
  decide,
  type EvseReport,
  emptyFeedSnapshot,
  evolve,
  evseKeyOf,
  FeedId,
  type FeedSnapshot,
  type PollOutcome,
  toPublishedStatus,
} from '@csp/open-data-ingestion';
import { type Instant, unwrap } from '@csp/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runReport, specsLinkFrom } from '../src/run.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-21T08:00:00.000Z');
const at = (min: number) => (T0 + min * MIN) as Instant;

const evse = (key: string, raw: string, polledMin: number): EvseReport => ({
  evseKey: evseKeyOf('LOC', key),
  status: toPublishedStatus(raw),
  reportedAt: at(polledMin - 2),
  timestampProblem: null,
  description: { maxPowerKw: 150, accessHours: { kind: 'Always' } },
});
const complete = (reports: readonly EvseReport[]): PollOutcome => ({
  kind: 'Complete',
  reports,
  rejected: [],
  nonStandardEnvelope: null,
});

/**
 * Two feeds polled every 10 minutes, 08:00–10:00. Both miss the reads at 09:00, 09:10 and 09:20,
 * so each is unobserved 09:20–09:30 (the 08:50 read carries 30 minutes). The UK feed's misses are
 * no DNS answer (ours); the EU feed's are HTTP 503 (the feed's).
 */
const write = async (dataDir: string) => {
  const log = createFileFeedLog(dataDir);
  const feeds = [
    { id: 'uk-t', miss: 'Network: getaddrinfo EAI_AGAIN feed.example', keys: ['A', 'B'] },
    { id: 'eu-t', miss: 'Http: HTTP 503', keys: ['X'] },
  ];
  for (const f of feeds) {
    const feedId = unwrap(FeedId.of(f.id));
    await log.repair(feedId);
    let s: FeedSnapshot = emptyFeedSnapshot(feedId);
    for (let m = 0; m <= 120; m += 10) {
      const outcome: PollOutcome =
        m >= 60 && m <= 80
          ? { kind: 'Failed', failure: f.miss }
          : complete(f.keys.map((k) => evse(k, k === 'B' && m < 30 ? 'OUTOFORDER' : 'AVAILABLE', m)));
      const events = decide(s, { polledAt: at(m), durationMs: 900, outcome });
      s = evolve(s, events);
      await log.append({ feedId, polledAt: at(m), pages: [], events });
    }
  }
};

describe('the open-data report job, end to end over a file log', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'csp-report-'));
    await write(join(dir, 'data'));
    const feed = (id: string) => ({ id, intervalSeconds: 600 });
    await writeFile(join(dir, 'uk.json'), JSON.stringify({ feeds: [feed('uk-t'), feed('uk-none')] }));
    const notice = {
      format: 'datex2-3.7-afir',
      attribution: 'Source: An access point, licence CC BY 4.0',
      licence: 'CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)',
    };
    await writeFile(join(dir, 'eu.json'), JSON.stringify({ feeds: [{ ...feed('eu-t'), ...notice }] }));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const job = () => ({
    dataDir: join(dir, 'data'),
    catalogues: { UK: join(dir, 'uk.json'), EU: join(dir, 'eu.json') },
    from: at(0),
    to: at(120),
    outDir: join(dir, 'out'),
    labelKey: 'test-key-that-is-not-used-anywhere-else',
  });

  it('measures each feed by its region’s pack and says whose doing the unobserved time was', async () => {
    const { report, invalid } = await runReport(job());
    expect(invalid).toBe(0);
    expect(report.withoutData).toBe(1);
    const uk = report.feeds.find((f) => f.region === 'UK');
    const eu = report.feeds.find((f) => f.region === 'EU');
    // A: 110 min working. B: 30 min out of order, 80 working. Each is unobserved 09:20–09:30.
    expect(uk?.figures).toMatchObject({ law: 0.8636, guidance: 0.8636, coverage: 0.9167 });
    expect(uk?.unobserved).toMatchObject({ ours: 1, notReached: 1, feed: 0, unclear: 0 });
    expect(eu?.figures).toMatchObject({ completeness: 1, coverage: 0.9167 });
    expect(eu?.unobserved).toMatchObject({ ours: 0, feed: 1, unclear: 0 });
    expect(uk?.polls).toMatchObject({ attempted: 12, complete: 9, failed: 3, byKind: { Network: 3 } });
  });

  it('writes Markdown and JSON that never name a feed, and the same input gives the same bytes', async () => {
    await runReport(job());
    const md = await readFile(join(dir, 'out', 'open-data-report.md'), 'utf8');
    const json = await readFile(join(dir, 'out', 'open-data-report.json'), 'utf8');
    for (const id of ['uk-t', 'eu-t', 'uk-none']) {
      expect(md).not.toContain(id);
      expect(json).not.toContain(id);
    }
    await runReport(job());
    expect(await readFile(join(dir, 'out', 'open-data-report.md'), 'utf8')).toBe(md);
    expect(await readFile(join(dir, 'out', 'open-data-report.json'), 'utf8')).toBe(json);
  });

  it("carries a source's attribution, licence and what changed, once, when its data is in the report", async () => {
    const { report } = await runReport(job());
    expect(report.sources).toEqual([
      {
        attribution: 'Source: An access point, licence CC BY 4.0',
        licence: 'CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)',
        changes: expect.stringContaining('50 kW and above'),
      },
    ]);
    const md = await readFile(join(dir, 'out', 'open-data-report.md'), 'utf8');
    expect(md).toContain('## Sources');
    expect(md).toContain('- Source: An access point, licence CC BY 4.0. Licence: CC BY 4.0');
  });

  it('publishes how much of the window was settled as a share, never an instant', async () => {
    const { report } = await runReport(job());
    expect(report.feeds.map((f) => f.basis.settled)).toEqual([1, 1]);
    const json = await readFile(join(dir, 'out', 'open-data-report.json'), 'utf8');
    // The window's own bounds are the only instants in the report.
    const instants = new Set(json.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g));
    expect([...instants].sort()).toEqual([report.window.from, report.window.to]);
  });

  it('refuses a data folder with no collector log, rather than reporting nothing', async () => {
    await expect(runReport({ ...job(), dataDir: join(dir, 'nowhere') })).rejects.toThrow(/No collector log/);
  });
});

describe('the Markdown links to the specs from wherever the report is written', () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  it.each([
    ['docs/reports', '../specs/'],
    ['docs', 'specs/'],
    ['docs/specs', './'],
  ])('from %s', (out, link) => {
    expect(specsLinkFrom(join(repo, out))).toBe(link);
  });
});
