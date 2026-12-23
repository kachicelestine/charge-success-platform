import type { Instant } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import { createHmacFeedLabeler } from '../../src/adapters/outbound/hmac-feed-labeler.ts';
import { renderOpenDataReportMarkdown } from '../../src/adapters/outbound/markdown-report.ts';
import type { DataQualitySource, FeedDataQuality } from '../../src/application/ports/data-quality-source.ts';
import type { FeedLabeler } from '../../src/application/ports/feed-labeler.ts';
import type { StatusTimeSource } from '../../src/application/ports/status-time-source.ts';
import { openDataReport, sizeBand } from '../../src/application/queries/open-data-report.ts';
import type { PollAttempt } from '../../src/domain/unobserved-cause.ts';
import { EXAMPLE, H, WINDOW } from '../spec-example.ts';

const MIN = 60_000;
const POLICY = { version: 'status-time@v1', carryMs: 30 * MIN };

/**
 * Polled every 15 minutes from 07:30. The 16:30 read is the last complete one, so the feed is observed
 * until 17:00 (A's unobserved hour is 17:00–18:00); every poll after it is refused.
 */
const attempts: PollAttempt[] = [];
for (let t = WINDOW.from - 30 * MIN; t < WINDOW.to; t += 15 * MIN)
  attempts.push({ at: t as Instant, cause: t > WINDOW.from + 8.5 * H ? 'Refused' : 'Ok' });

const quality = (evses: number | null): FeedDataQuality => ({
  polls: {
    complete: 34,
    partial: 0,
    failed: 6,
    byCause: { Ok: 34, NotReached: 0, Refused: 6, Uncertain: 0 },
    byKind: { Http: 6 },
  },
  issues: { MissingTimestamp: 1, NonStandardStatus: 2 },
  evsesWithIssues: 2,
  vanished: 0,
  evses,
  freshness: { polls: 34, medianAgeMinutes: 12.345, withoutTimestamp: 0.123456, olderThanADay: 0 },
  attempts,
});

const statusTime: StatusTimeSource = {
  statusTime: async (feedId) =>
    feedId === 'missing' ? null : { intervals: EXAMPLE, gaps: 0, settledUntil: '2026-12-21T18:00:00.000Z' },
};
const dataQuality: DataQualitySource = {
  dataQuality: async (feedId, _w, attemptsFrom) => {
    expect(attemptsFrom).toBe(WINDOW.from - 30 * MIN);
    return feedId === 'missing' ? null : quality(feedId === 'uk-big' ? 6_000 : 5);
  },
};
const labels: Record<string, string> = {
  'uk-small': 'feed-b',
  'uk-big': 'feed-a',
  'eu-one': 'feed-c',
  missing: 'feed-d',
};
const labeler: FeedLabeler = { label: (id) => labels[id] ?? 'feed-z' };
const report = openDataReport({ statusTime, dataQuality, labeler, statusTimePolicy: POLICY });

const FEEDS = [
  { feedId: 'uk-small', region: 'UK' },
  { feedId: 'eu-one', region: 'EU' },
  { feedId: 'uk-big', region: 'UK' },
  { feedId: 'missing', region: 'UK' },
] as const;

describe('the open-data report', () => {
  it("applies the region's pack and gives the spec's figures, rounded to 0.01 points", async () => {
    const r = await report(FEEDS, WINDOW);
    if (!r.ok) throw new Error(r.error.kind);
    const uk = r.value.feeds.find((f) => f.label === 'feed-b');
    expect(uk?.figures).toMatchObject({
      pack: 'uk-pcpr-2023-reg7@v1',
      rapidEvses: 'under 100',
      powerUnknownEvses: 'under 100',
      law: 0.9545,
      guidance: 0.9474,
      reliableOnlyIfIneligible: 0.1429,
      coverage: 0.9615,
    });
    expect(r.value.feeds.find((f) => f.label === 'feed-c')?.figures).toMatchObject({
      pack: 'eu-afir-art20-data@v1',
      completeness: 0.8776,
      coverage: 0.98,
    });
    expect(r.value.withoutData).toBe(1);
    expect(r.value.policies).toEqual({
      statusTime: 'status-time@v1',
      carryMinutes: 30,
      unobservedCause: 'unobserved-cause@v1',
      uk: 'uk-pcpr-2023-reg7@v1',
      afir: 'eu-afir-art20-data@v1',
    });
  });

  it('splits unobserved time by cause: the hour A was unobserved, every poll that could cover it was refused', async () => {
    const r = await report(FEEDS, WINDOW);
    if (!r.ok) throw new Error(r.error.kind);
    expect(r.value.feeds.find((f) => f.label === 'feed-b')?.unobserved).toEqual({
      policy: 'unobserved-cause@v1',
      ours: 0,
      notPolled: 0,
      notReached: 0,
      feed: 1,
      unclear: 0,
      backingOff: 0,
    });
  });

  it('counts backing off after a refusal as unclear, never as ours', async () => {
    // One refused poll at 16:45, then none: 17:00–17:15 refused, 17:15–18:00 the collector backs off.
    const backingOff: DataQualitySource = {
      dataQuality: async () => ({
        ...quality(5),
        attempts: attempts
          .filter((a) => a.at <= WINDOW.from + 8.75 * H)
          .map((a) =>
            a.at === WINDOW.from + 8.75 * H
              ? { ...a, cause: 'Refused' as const, backoffUntil: (WINDOW.to + H) as Instant }
              : { ...a, cause: 'Ok' as const },
          ),
      }),
    };
    const r = await openDataReport({
      statusTime,
      dataQuality: backingOff,
      labeler,
      statusTimePolicy: POLICY,
    })([{ feedId: 'uk-small', region: 'UK' }], WINDOW);
    if (!r.ok) throw new Error(r.error.kind);
    expect(r.value.feeds[0]?.unobserved).toEqual({
      policy: 'unobserved-cause@v1',
      ours: 0,
      notPolled: 0,
      notReached: 0,
      feed: 0.25,
      unclear: 0.75,
      backingOff: 0.75,
    });
  });

  it("lists a source's notice once, and only when its data is in the report", async () => {
    const notice = { attribution: 'Source: an access point', licence: 'CC BY 4.0', changes: 'filtered' };
    const r = await report(
      [
        { feedId: 'eu-one', region: 'EU', notice },
        { feedId: 'uk-small', region: 'UK', notice },
        { feedId: 'missing', region: 'UK', notice: { ...notice, attribution: 'Source: unused' } },
      ],
      WINDOW,
    );
    if (!r.ok) throw new Error(r.error.kind);
    expect(r.value.sources).toEqual([notice]);
    expect(renderOpenDataReportMarkdown(r.value)).toContain(
      '- Source: an access point. Licence: CC BY 4.0. Changes: filtered',
    );
    const none = await report([{ feedId: 'uk-small', region: 'UK' }], WINDOW);
    if (!none.ok) throw new Error(none.error.kind);
    expect(none.value.sources).toEqual([]);
    expect(renderOpenDataReportMarkdown(none.value)).not.toContain('## Sources');
  });

  it('says how much of the window was settled, as a share', async () => {
    const half: StatusTimeSource = {
      statusTime: async () => ({
        intervals: EXAMPLE,
        gaps: 0,
        settledUntil: new Date(WINDOW.from + 5 * H).toISOString(),
      }),
    };
    const make = openDataReport({ statusTime: half, dataQuality, labeler, statusTimePolicy: POLICY });
    const r = await make([{ feedId: 'uk-small', region: 'UK' }], WINDOW);
    if (!r.ok) throw new Error(r.error.kind);
    expect(r.value.feeds[0]?.basis).toEqual({ gaps: 0, settled: 0.5 });
    expect(renderOpenDataReportMarkdown(r.value)).toContain('| feed-b | 0 | 50.00% |');
  });

  it('is anonymous by construction: labels in label order, bands, shares, no feed ID and no EVSE-time', async () => {
    const r = await report(FEEDS, WINDOW);
    if (!r.ok) throw new Error(r.error.kind);
    expect(r.value.feeds.map((f) => f.label)).toEqual(['feed-a', 'feed-b', 'feed-c']);
    expect(r.value.feeds[0]?.evses).toBe('5,000 or more');
    const json = JSON.stringify(r.value);
    for (const id of ['uk-small', 'uk-big', 'eu-one', 'missing']) expect(json).not.toContain(id);
    // Every number is a share, a count of polls, minutes, or the target: never milliseconds.
    for (const ms of [H, 3_600_000, 36_000_000]) expect(json).not.toContain(`:${ms}`);
    // The window's own bounds are its only instants: status time settled to 18:00 is all of it.
    expect([...new Set(json.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g))].sort()).toEqual([
      r.value.window.from,
      r.value.window.to,
    ]);
    expect(r.value.feeds.map((f) => f.basis.settled)).toEqual([1, 1, 1]);
    expect(r.value.feeds[1]?.issues).toEqual({
      onsetsPerEvse: { MissingTimestamp: 0.2, NonStandardStatus: 0.4 },
      evsesWithIssues: 0.4,
      vanished: 0,
    });
    // Published numbers are counts, minutes to 0.1, or shares to 4 decimal places: never raw ratios.
    const numbers: number[] = [];
    JSON.parse(json, (_k, v) => {
      if (typeof v === 'number') numbers.push(v);
      return v;
    });
    expect(numbers.filter((x) => Math.round(x * 10_000) / 10_000 !== x)).toEqual([]);
    expect(r.value.feeds[0]?.issues.onsetsPerEvse).toEqual({
      MissingTimestamp: 0.0002,
      NonStandardStatus: 0.0003,
    });
    expect(r.value.feeds[1]?.freshness).toEqual({
      polls: 34,
      medianAgeMinutes: 12.3,
      withoutTimestamp: 0.1235,
      olderThanADay: 0,
    });
  });

  it("reads a UK feed's unobserved time over rapid EVSEs in access hours only, as the law does", async () => {
    // F (22 kW) is unobserved 08:00–08:30, while complete reads ran: unclear, but not assessed in the UK.
    const withF: StatusTimeSource = {
      statusTime: async () => ({
        intervals: [
          ...EXAMPLE,
          {
            evseKey: 'F',
            from: WINDOW.from,
            to: (WINDOW.from + 30 * MIN) as Instant,
            status: null,
            description: { maxPowerKw: 22, accessHours: { kind: 'Always' } },
          },
        ],
        gaps: 0,
        settledUntil: null,
      }),
    };
    const make = openDataReport({ statusTime: withF, dataQuality, labeler, statusTimePolicy: POLICY });
    const r = await make(
      [
        { feedId: 'uk-small', region: 'UK' },
        { feedId: 'eu-one', region: 'EU' },
      ],
      WINDOW,
    );
    if (!r.ok) throw new Error(r.error.kind);
    expect(r.value.feeds.map((f) => f.basis.settled)).toEqual([0, 0]); // nothing settled yet
    expect(r.value.feeds.map((f) => [f.region, f.unobserved.feed, f.unobserved.unclear])).toEqual([
      ['UK', 1, 0],
      ['EU', 0.6667, 0.3333],
    ]);
  });

  it('leaves out a feed that was not polled in the window, though it has status time', async () => {
    const quiet: DataQualitySource = {
      dataQuality: async () => ({
        ...quality(5),
        polls: {
          complete: 0,
          partial: 0,
          failed: 0,
          byCause: { Ok: 0, NotReached: 0, Refused: 0, Uncertain: 0 },
          byKind: {},
        },
        attempts: [],
      }),
    };
    const r = await openDataReport({ statusTime, dataQuality: quiet, labeler, statusTimePolicy: POLICY })(
      [{ feedId: 'uk-small', region: 'UK' }],
      WINDOW,
    );
    expect(r.ok && r.value).toMatchObject({ feeds: [], withoutData: 1 });
  });

  it('refuses to publish two feeds under one label, and an empty window', async () => {
    const same = openDataReport({
      statusTime,
      dataQuality,
      labeler: { label: () => 'feed-x' },
      statusTimePolicy: POLICY,
    });
    expect(await same(FEEDS, WINDOW)).toEqual({
      ok: false,
      error: { kind: 'LabelCollision', label: 'feed-x' },
    });
    expect(await report(FEEDS, { from: WINDOW.to, to: WINDOW.to })).toEqual({
      ok: false,
      error: { kind: 'EmptyWindow' },
    });
  });

  it('renders Markdown with the labels and bands only', async () => {
    const r = await report(FEEDS, WINDOW);
    if (!r.ok) throw new Error(r.error.kind);
    const md = renderOpenDataReportMarkdown(r.value);
    expect(md).toContain('| feed-b | under 100 | 95.45% | 94.74% | 14.29% | 96.15% |');
    expect(md).toContain('| feed-c | under 100 | 87.76% | 98.00% |');
    expect(md).toContain('| feed-b | UK | 0.00% | 0.00% | 0.00% | 100.00% | 0.00% | 0.00% |');
    expect(md).toContain('1 feed(s) in scope were not polled in the window.');
    for (const id of ['uk-small', 'uk-big', 'eu-one']) expect(md).not.toContain(id);
  });
});

describe('size bands and labels', () => {
  it('bands EVSE counts widely enough that a band names no network', () => {
    expect([0, 1, 99, 100, 999, 1_000, 4_999, 5_000].map(sizeBand)).toEqual([
      'none',
      'under 100',
      'under 100',
      '100–999',
      '100–999',
      '1,000–4,999',
      '1,000–4,999',
      '5,000 or more',
    ]);
  });

  it('labels with a keyed HMAC: stable for one key, different for another, and never without a key', () => {
    const k1 = createHmacFeedLabeler('k'.repeat(32));
    const k2 = createHmacFeedLabeler('j'.repeat(32));
    expect(k1.label('uk-test')).toMatch(/^feed-[0-9a-f]{8}$/);
    expect(k1.label('uk-test')).toBe(k1.label('uk-test'));
    expect(k1.label('uk-test')).not.toBe(k2.label('uk-test'));
    expect(k1.label('uk-test')).not.toBe(k1.label('uk-test2'));
    expect(() => createHmacFeedLabeler('short')).toThrow(RangeError);
  });
});
