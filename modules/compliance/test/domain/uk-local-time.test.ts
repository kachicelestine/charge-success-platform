import type { Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AccessHours, TimeWindow } from '../../src/domain/status-time.ts';
import { ukOffsetMs, ukOpenParts, ukWallToUtc } from '../../src/domain/uk-local-time.ts';

const t = (iso: string) => Date.parse(iso) as Instant;
const H = 3_600_000;
const win = (from: string, to: string): TimeWindow => ({ from: t(from), to: t(to) });
const weekly = (...periods: [number, string, string][]): AccessHours => ({
  kind: 'Weekly',
  periods: periods.map(([weekday, begin, end]) => ({ weekday, begin, end })),
});
const iso = (parts: TimeWindow[]) =>
  parts.map((p) => [new Date(p.from).toISOString(), new Date(p.to).toISOString()]);

describe('UK local time', () => {
  it('is BST from 01:00 UTC on the last Sunday of March to 01:00 UTC on the last Sunday of October', () => {
    expect(ukOffsetMs(t('2026-03-29T00:59:59.999Z'))).toBe(0);
    expect(ukOffsetMs(t('2026-03-29T01:00:00.000Z'))).toBe(H);
    expect(ukOffsetMs(t('2026-07-01T12:00:00.000Z'))).toBe(H);
    expect(ukOffsetMs(t('2026-10-25T00:59:59.999Z'))).toBe(H);
    expect(ukOffsetMs(t('2026-10-25T01:00:00.000Z'))).toBe(0);
    expect(ukOffsetMs(t('2026-12-23T12:00:00.000Z'))).toBe(0);
    // GOV.UK lists 2027's changes as 28 March and 31 October.
    expect(ukOffsetMs(t('2027-03-28T00:59:59.999Z'))).toBe(0);
    expect(ukOffsetMs(t('2027-03-28T01:00:00.000Z'))).toBe(H);
    expect(ukOffsetMs(t('2027-10-31T00:59:59.999Z'))).toBe(H);
    expect(ukOffsetMs(t('2027-10-31T01:00:00.000Z'))).toBe(0);
  });

  it('places wall-clock times, including the hour skipped in spring and the hour repeated in autumn', () => {
    const wall = (s: string) => Date.parse(`${s}Z`);
    expect(ukWallToUtc(wall('2026-07-01T09:00:00'))).toBe(t('2026-07-01T08:00:00Z'));
    expect(ukWallToUtc(wall('2026-12-21T09:00:00'))).toBe(t('2026-12-21T09:00:00Z'));
    // 01:30 doesn't exist on 29 March: read as GMT, which the wall shows as 02:30.
    expect(ukWallToUtc(wall('2026-03-29T01:30:00'))).toBe(t('2026-03-29T01:30:00Z'));
    // 01:30 happens twice on 25 October: the first, in BST.
    expect(ukWallToUtc(wall('2026-10-25T01:30:00'))).toBe(t('2026-10-25T00:30:00Z'));
  });
});

describe('UK access hours', () => {
  it('opens the whole window when the site is always open or its hours are not published', () => {
    const w = win('2026-12-21T08:00:00Z', '2026-12-21T18:00:00Z');
    expect(ukOpenParts({ kind: 'Always' }, w)).toEqual([w]);
    expect(ukOpenParts({ kind: 'NotPublished' }, w)).toEqual([w]);
  });

  it('reads weekday hours in local time: the same opening is an hour earlier in UTC in summer', () => {
    const weekdays = weekly(...[1, 2, 3, 4, 5].map((d): [number, string, string] => [d, '08:00', '20:00']));
    const winter = ukOpenParts(weekdays, win('2026-12-21T00:00:00Z', '2026-12-28T00:00:00Z'));
    expect(iso(winter)).toEqual(
      [21, 22, 23, 24, 25].map((d) => [`2026-12-${d}T08:00:00.000Z`, `2026-12-${d}T20:00:00.000Z`]),
    );
    const summer = ukOpenParts(weekdays, win('2026-07-06T00:00:00Z', '2026-07-13T00:00:00Z'));
    expect(iso(summer)).toEqual(
      ['06', '07', '08', '09', '10'].map((d) => [`2026-07-${d}T07:00:00.000Z`, `2026-07-${d}T19:00:00.000Z`]),
    );
  });

  it('gives a Sunday open all day 23 hours when the clocks go forward and 25 when they go back', () => {
    const sundays = weekly([7, '00:00', '24:00']);
    expect(iso(ukOpenParts(sundays, win('2026-03-28T00:00:00Z', '2026-03-31T00:00:00Z')))).toEqual([
      ['2026-03-29T00:00:00.000Z', '2026-03-29T23:00:00.000Z'],
    ]);
    expect(iso(ukOpenParts(sundays, win('2026-10-24T00:00:00Z', '2026-10-27T00:00:00Z')))).toEqual([
      ['2026-10-24T23:00:00.000Z', '2026-10-26T00:00:00.000Z'],
    ]);
  });

  it('runs a period past midnight when its end is not after its begin, and merges overlaps', () => {
    const w = win('2026-12-21T00:00:00Z', '2026-12-28T00:00:00Z');
    expect(iso(ukOpenParts(weekly([5, '22:00', '02:00']), w))).toEqual([
      ['2026-12-25T22:00:00.000Z', '2026-12-26T02:00:00.000Z'],
    ]);
    expect(iso(ukOpenParts(weekly([1, '08:00', '12:00'], [1, '11:00', '14:00']), w))).toEqual([
      ['2026-12-21T08:00:00.000Z', '2026-12-21T14:00:00.000Z'],
    ]);
  });

  it('returns sorted, disjoint parts inside the window, for any hours and window', async () => {
    const hhmm = fc
      .tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
      .map(([h, m]) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    const period = fc.tuple(fc.integer({ min: 1, max: 7 }), hhmm, fc.oneof(hhmm, fc.constant('24:00')));
    const from = fc.integer({ min: Date.parse('2026-01-01'), max: Date.parse('2027-12-31') });
    await fc.assert(
      fc.property(
        fc.array(period, { maxLength: 6 }),
        from,
        fc.integer({ min: 0, max: 20 * 24 * H }),
        (ps, f, len) => {
          const w = { from: f as Instant, to: (f + len) as Instant };
          const parts = ukOpenParts(weekly(...ps), w);
          let last = w.from as number;
          for (const p of parts) {
            expect(p.from).toBeGreaterThanOrEqual(last);
            expect(p.to).toBeGreaterThan(p.from);
            expect(p.to).toBeLessThanOrEqual(w.to);
            last = p.to + 1;
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
