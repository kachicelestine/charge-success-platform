import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { afirDataClass, assessAfirData, EU_AFIR_ART20_DATA_V1 } from '../../src/domain/afir-data.ts';
import type { OcpiStatus } from '../../src/domain/status-time.ts';
import { intervals, windows } from '../arbitraries.ts';
import { EXAMPLE, H, WINDOW } from '../spec-example.ts';

const pack = EU_AFIR_ART20_DATA_V1;

describe('eu-afir-art20-data@v1', () => {
  it('counts a status complete when it says whether the point works and, if it does, whether it is free', () => {
    const c = (s: OcpiStatus) => afirDataClass({ kind: 'Ocpi', status: s });
    const complete: OcpiStatus[] = [
      'Available',
      'Charging',
      'Reserved',
      'Inoperative',
      'OutOfOrder',
      'Planned',
      'Removed',
    ];
    expect(complete.map(c)).toEqual(complete.map(() => 'Complete'));
    expect([c('Blocked'), c('Unknown')]).toEqual(['Blocked', 'Unknown']);
    expect(afirDataClass({ kind: 'Unrecognised', raw: 'WORKING' })).toBe('Unrecognised');
  });

  it("gives the spec's worked example: completeness 43/49, coverage 49/50", () => {
    const r = assessAfirData(EXAMPLE, WINDOW, pack);
    expect(r.timeMs).toEqual({
      complete: 43 * H,
      blocked: 1 * H,
      unknown: 4 * H,
      unrecognised: 1 * H,
      unobserved: 1 * H,
    });
    expect(r.evses).toBe(5);
    expect(r.completeness).toBeCloseTo(43 / 49, 12);
    expect(r.coverage).toBeCloseTo(49 / 50, 12);
    expect(r).toMatchObject({ pack: 'eu-afir-art20-data@v1', freshness: 'NotMeasurable' });
  });

  it('accounts for every millisecond of published time in the window', async () => {
    await fc.assert(
      fc.property(intervals, windows, (xs, w) => {
        const r = assessAfirData(xs, w, pack);
        const total = xs.reduce(
          (s, i) => s + Math.max(0, Math.min(i.to, w.to) - Math.max(i.from, w.from)),
          0,
        );
        expect(Object.values(r.timeMs).reduce((a, b) => a + b, 0)).toBe(total);
        if (r.completeness !== null) expect(r.completeness).toBeLessThanOrEqual(1);
      }),
      { numRuns: 200 },
    );
  });
});
