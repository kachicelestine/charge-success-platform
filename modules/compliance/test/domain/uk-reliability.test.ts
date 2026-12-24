import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { OcpiStatus } from '../../src/domain/status-time.ts';
import { ukOpenParts } from '../../src/domain/uk-local-time.ts';
import {
  assessUkReliability,
  reg7Class,
  UK_PCPR_2023_REG7_V1,
  type UkReliabilityPack,
} from '../../src/domain/uk-reliability.ts';
import { intervals, windows } from '../arbitraries.ts';
import { EXAMPLE, H, WINDOW } from '../spec-example.ts';

const pack = UK_PCPR_2023_REG7_V1;

describe('uk-pcpr-2023-reg7@v1', () => {
  it('classifies statuses as regulation 7(3) and (4) and the guidance read them', () => {
    const byClass = (s: OcpiStatus) => reg7Class({ kind: 'Ocpi', status: s });
    expect(['Available', 'Charging', 'Reserved'].map((s) => byClass(s as OcpiStatus))).toEqual([
      'Working',
      'Working',
      'Working',
    ]);
    expect([byClass('Unknown'), byClass('Blocked')]).toEqual(['Ineligible', 'Ineligible']);
    expect([byClass('Inoperative'), byClass('OutOfOrder')]).toEqual(['NotWorking', 'NotWorking']);
    expect([byClass('Planned'), byClass('Removed')]).toEqual(['NotCovered', 'NotCovered']);
    expect(reg7Class({ kind: 'Unrecognised', raw: 'WORKING' })).toBe('Unrecognised');
  });

  it("gives the spec's worked example: law 21/22, guidance 18/19", () => {
    const r = assessUkReliability(EXAMPLE, WINDOW, pack);
    expect(r.timeMs).toEqual({
      working: 18 * H,
      ineligible: 3 * H,
      notWorking: 1 * H,
      notCovered: 2 * H,
      unrecognised: 1 * H,
      unobserved: 1 * H,
      outsideHours: 4 * H,
      powerUnknown: 10 * H,
    });
    expect(r.evses).toEqual({ rapid: 3, powerUnknown: 1 });
    expect(r.law).toBeCloseTo(21 / 22, 12);
    expect(r.guidance).toBeCloseTo(18 / 19, 12);
    expect(r.reliableOnlyIfIneligible).toBeCloseTo(3 / 21, 12);
    expect(r.coverage).toBeCloseTo(25 / 26, 12);
    expect(r).toMatchObject({ pack: 'uk-pcpr-2023-reg7@v1', target: 0.99, window: WINDOW });
  });

  it('binds the v1 name to its rules: other numbers are not a v1 pack (checked by the typecheck)', () => {
    expect(pack).toEqual({ version: 'uk-pcpr-2023-reg7@v1', rapidKw: 50, target: 0.99 });
    // @ts-expect-error a 22 kW threshold assesses other chargers, so it needs a new pack version
    const lowerThreshold: UkReliabilityPack = { ...pack, rapidKw: 22 };
    // @ts-expect-error a different target is a different rule, so it needs a new pack version
    const lowerTarget: UkReliabilityPack = { ...pack, target: 0.97 };
    expect([lowerThreshold.version, lowerTarget.version]).toEqual([pack.version, pack.version]);
  });

  it('counts only the window: the same example over 12:00–18:00', () => {
    const r = assessUkReliability(
      EXAMPLE,
      { from: WINDOW.from + 4 * H, to: WINDOW.to } as typeof WINDOW,
      pack,
    );
    // A: Available 4, OutOfOrder 1, unobserved 1. B: Charging 4 in hours, 2 outside. E: Reserved 6.
    expect(r.timeMs).toMatchObject({
      working: 14 * H,
      notWorking: 1 * H,
      unobserved: 1 * H,
      outsideHours: 2 * H,
    });
    expect(r.law).toBeCloseTo(14 / 15, 12);
  });

  it('has no share when nothing was measured', () => {
    const r = assessUkReliability([], WINDOW, pack);
    expect([r.law, r.guidance, r.reliableOnlyIfIneligible, r.coverage]).toEqual([null, null, null, null]);
  });

  it('accounts for every millisecond of rapid time, and the law never reads lower than the guidance', async () => {
    await fc.assert(
      fc.property(intervals, windows, (xs, w) => {
        const r = assessUkReliability(xs, w, pack);
        const clipped = (i: (typeof xs)[number]) =>
          Math.max(0, Math.min(i.to, w.to) - Math.max(i.from, w.from));
        const rapid = xs
          .filter((i) => (i.description?.maxPowerKw ?? -1) >= 50)
          .reduce((s, i) => s + clipped(i), 0);
        const unknownPower = xs
          .filter((i) => (i.description?.maxPowerKw ?? null) === null)
          .reduce((s, i) => s + clipped(i), 0);
        const { powerUnknown, ...rest } = r.timeMs;
        expect(Object.values(rest).reduce((a, b) => a + b, 0)).toBe(rapid);
        expect(powerUnknown).toBe(unknownPower);
        for (const share of [r.law, r.guidance, r.reliableOnlyIfIneligible, r.coverage])
          if (share !== null) {
            expect(share).toBeGreaterThanOrEqual(0);
            expect(share).toBeLessThanOrEqual(1);
          }
        if (r.law !== null && r.guidance !== null) expect(r.law).toBeGreaterThanOrEqual(r.guidance - 1e-12);
        // The guidance's own formula, with M the classified time and the exempt statuses taken out.
        const t = r.timeMs;
        const m = t.working + t.ineligible + t.notWorking + t.notCovered;
        const exempt = t.ineligible + t.notCovered;
        if (m - exempt > 0) expect(r.guidance).toBeCloseTo((m - exempt - t.notWorking) / (m - exempt), 12);
      }),
      { numRuns: 300 },
    );
  });

  it('assesses a rapid EVSE only inside its access hours', async () => {
    await fc.assert(
      fc.property(intervals, windows, (xs, w) => {
        const r = assessUkReliability(xs, w, pack);
        let open = 0;
        for (const i of xs) {
          if ((i.description?.maxPowerKw ?? -1) < 50) continue;
          const from = Math.max(i.from, w.from);
          const to = Math.min(i.to, w.to);
          if (to <= from) continue;
          for (const p of ukOpenParts(i.description?.accessHours ?? { kind: 'NotPublished' }, {
            from,
            to,
          } as typeof w))
            open += p.to - p.from;
        }
        const { outsideHours, powerUnknown, ...inHours } = r.timeMs;
        expect(Object.values(inHours).reduce((a, b) => a + b, 0)).toBe(open);
      }),
      { numRuns: 200 },
    );
  });
});
