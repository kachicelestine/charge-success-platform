import type { Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { afirAssessedParts, assessAfirData, EU_AFIR_ART20_DATA_V1 } from '../../src/domain/afir-data.ts';
import type { StatusInterval, TimeWindow } from '../../src/domain/status-time.ts';
import {
  assessUkReliability,
  UK_PCPR_2023_REG7_V1,
  ukAssessedParts,
} from '../../src/domain/uk-reliability.ts';
import { type PollAttempt, type PollCause, unobservedByCause } from '../../src/domain/unobserved-cause.ts';
import { intervals, T0, windows } from '../arbitraries.ts';

const MIN = 60_000;
const CARRY = 30 * MIN;
const uk = ukAssessedParts(UK_PCPR_2023_REG7_V1);

/**
 * The worked example in docs/specs/open-data-quality.md: Monday 21 December 2026, 08:00–12:00 UTC,
 * one rapid EVSE (R) and one 22 kW EVSE (S), both always open, polled every 15 minutes or so.
 */
const clock = (hhmm: string) => Date.parse(`2026-12-21T${hhmm}:00.000Z`) as Instant;
const WINDOW: TimeWindow = { from: clock('08:00'), to: clock('12:00') };
const ATTEMPTS: PollAttempt[] = (
  [
    ['08:00', 'Ok'],
    ['08:15', 'NotReached'],
    ['08:30', 'NotReached'],
    ['08:45', 'Refused'],
    ['09:00', 'Refused'],
    ['09:15', 'Refused'],
    ['09:30', 'Ok'],
    // 09:45–10:45: the collector's laptop is asleep; nothing is polled.
    ['11:00', 'Uncertain'],
    ['11:15', 'Ok'],
    ['11:30', 'Ok'],
  ] as const
).map(([t, cause]) => ({ at: clock(t), cause }));
const AVAILABLE = { kind: 'Ocpi', status: 'Available' } as const;
const evse = (evseKey: string, maxPowerKw: number): StatusInterval[] =>
  (
    [
      ['08:00', '08:30', AVAILABLE],
      ['08:30', '09:30', null],
      ['09:30', '10:00', AVAILABLE],
      ['10:00', '11:15', null],
      ['11:15', '12:00', AVAILABLE],
    ] as const
  ).map(([from, to, status]) => ({
    evseKey,
    from: clock(from),
    to: clock(to),
    status,
    description: { maxPowerKw, accessHours: { kind: 'Always' } },
  }));
const EXAMPLE = [...evse('R', 150), ...evse('S', 22)];

describe('unobserved-cause@v1', () => {
  it("gives the spec's worked example: 60 not polled, 15 not reached, 30 refused, 30 unclear", () => {
    const r = unobservedByCause(EXAMPLE, ATTEMPTS, WINDOW, uk, CARRY);
    expect(r).toEqual({
      policy: 'unobserved-cause@v1',
      timeMs: {
        notPolled: 60 * MIN,
        backingOff: 0,
        notReached: 15 * MIN,
        refused: 30 * MIN,
        unclear: 30 * MIN,
      },
    });
    expect(assessUkReliability(EXAMPLE, WINDOW, UK_PCPR_2023_REG7_V1).timeMs.unobserved).toBe(135 * MIN);
  });

  it('splits the same time for every EVSE the pack assesses: AFIR counts the 22 kW EVSE too', () => {
    const r = unobservedByCause(EXAMPLE, ATTEMPTS, WINDOW, afirAssessedParts, CARRY);
    expect(r.timeMs).toEqual({
      notPolled: 120 * MIN,
      backingOff: 0,
      notReached: 30 * MIN,
      refused: 60 * MIN,
      unclear: 60 * MIN,
    });
  });

  it('a complete read covers [t, t + carry): the 08:00 read does not count for 08:30', () => {
    // If it did, 08:30–08:45 would hold a complete read beside two unreached ones: unclear, not ours.
    const r = unobservedByCause(
      evse('R', 150),
      ATTEMPTS,
      { from: clock('08:30'), to: clock('08:45') },
      uk,
      CARRY,
    );
    expect(r.timeMs).toEqual({ notPolled: 0, backingOff: 0, notReached: 15 * MIN, refused: 0, unclear: 0 });
  });

  it('a complete read beside a refusal is unclear, never the feed: the two sources disagree', () => {
    // Status time says unobserved while the poll history has a complete read: facts were lost
    // upstream, or the inputs are from different runs. Either way the refusal proves nothing alone.
    const r = unobservedByCause(
      evse('R', 150),
      [
        { at: clock('08:45'), cause: 'Ok' },
        { at: clock('09:00'), cause: 'Refused' },
      ],
      { from: clock('09:00'), to: clock('09:15') },
      uk,
      CARRY,
    );
    expect(r.timeMs).toEqual({ notPolled: 0, backingOff: 0, notReached: 0, refused: 0, unclear: 15 * MIN });
  });

  it('counts only the window, and only unobserved time', () => {
    const r = unobservedByCause(EXAMPLE, ATTEMPTS, { from: clock('09:00'), to: clock('10:30') }, uk, CARRY);
    // 09:00–09:30 refused (every poll since 08:45 was refused); 10:00–10:30 nothing polled.
    expect(r.timeMs).toEqual({
      notPolled: 30 * MIN,
      backingOff: 0,
      notReached: 0,
      refused: 30 * MIN,
      unclear: 0,
    });
  });

  it('a gap while the collector backs off is unclear; past the due time it is ours', () => {
    // Refused three times; each refusal's backoff runs past the carry, so the polls fall far apart.
    const poll = (t: string, cause: PollCause, until: string | null = null): PollAttempt => ({
      at: clock(t),
      cause,
      backoffUntil: until === null ? null : clock(until),
    });
    const down = [{ ...evse('R', 150)[1], from: clock('08:30'), to: clock('10:00') } as StatusInterval];
    const window = { from: clock('08:30'), to: clock('10:00') };
    const backoff = [
      poll('08:00', 'Ok'),
      poll('08:10', 'Refused', '08:21'),
      poll('08:30', 'Refused', '09:15'),
      poll('09:10', 'Refused', '10:30'),
    ];
    // 08:30–09:00 and 09:10–09:40 refused. 09:00–09:10: waiting (the 08:30 backoff, cut short by the
    // 09:10 poll). 09:40–10:00: waiting for the poll due by 10:30.
    expect(unobservedByCause(down, backoff, window, uk, CARRY).timeMs).toEqual({
      notPolled: 0,
      backingOff: 30 * MIN,
      notReached: 0,
      refused: 60 * MIN,
      unclear: 0,
    });
    // The laptop sleeps: the poll due by 09:45 never comes. 09:40–09:45 waiting; after that, ours.
    const asleep = [...backoff.slice(0, 3), poll('09:10', 'Refused', '09:45')];
    expect(unobservedByCause(down, asleep, window, uk, CARRY).timeMs).toMatchObject({
      backingOff: 15 * MIN,
      notPolled: 15 * MIN,
    });
    // A later poll ends the wait even if the backoff would have run on: a restart polls at once.
    const restarted = [poll('08:00', 'Refused', '11:00'), poll('08:20', 'Ok')];
    expect(
      unobservedByCause(down, restarted, { from: clock('09:00'), to: clock('09:30') }, uk, CARRY).timeMs,
    ).toMatchObject({ backingOff: 0, notPolled: 30 * MIN });
    // Without a stated backoff, a gap is ours: the 09:30 read in the main example.
    expect(unobservedByCause(EXAMPLE, ATTEMPTS, WINDOW, uk, CARRY).timeMs.backingOff).toBe(0);
  });
});

const CAUSES: readonly PollCause[] = ['Ok', 'NotReached', 'Refused', 'Uncertain'];
const attempts: fc.Arbitrary<PollAttempt[]> = fc.array(
  fc
    .record({
      at: fc.integer({ min: -120, max: 62 * 60 }),
      cause: fc.constantFrom(...CAUSES),
      backoff: fc.option(fc.integer({ min: 0, max: 6 * 60 })),
    })
    .map(
      (r): PollAttempt => ({
        at: (T0 + r.at * MIN) as Instant,
        cause: r.cause,
        backoffUntil: r.backoff === null ? null : ((T0 + (r.at + r.backoff) * MIN) as Instant),
      }),
    ),
  { maxLength: 40 },
);
const carry = fc.constantFrom(5 * MIN, 30 * MIN, 120 * MIN);
const sum = (t: Record<string, number>) => Object.values(t).reduce((a, b) => a + b, 0);

describe('unobserved-cause@v1 properties', () => {
  it("the causes add up to each pack's unobserved time", async () => {
    await fc.assert(
      fc.property(intervals, attempts, windows, carry, (is, as, w, c) => {
        expect(sum(unobservedByCause(is, as, w, uk, c).timeMs)).toBe(
          assessUkReliability(is, w, UK_PCPR_2023_REG7_V1).timeMs.unobserved,
        );
        expect(sum(unobservedByCause(is, as, w, afirAssessedParts, c).timeMs)).toBe(
          assessAfirData(is, w, EU_AFIR_ART20_DATA_V1).timeMs.unobserved,
        );
      }),
    );
  });

  it('never blames the feed without a refusal, and relabelling a refusal never adds blame', async () => {
    await fc.assert(
      fc.property(
        intervals,
        attempts,
        windows,
        carry,
        fc.nat(),
        fc.constantFrom<PollCause>('Ok', 'NotReached', 'Uncertain'),
        (is, as, w, c, pick, other) => {
          const refused = (xs: readonly PollAttempt[]) =>
            unobservedByCause(is, xs, w, afirAssessedParts, c).timeMs.refused;
          if (!as.some((a) => a.cause === 'Refused')) expect(refused(as)).toBe(0);
          const unstated = as.map((a) => ({ ...a, backoffUntil: null }));
          expect(unobservedByCause(is, unstated, w, afirAssessedParts, c).timeMs.backingOff).toBe(0);
          const k = as.length === 0 ? -1 : pick % as.length;
          const relabelled = as.map((a, j) =>
            j === k && a.cause === 'Refused' ? { ...a, cause: other } : a,
          );
          expect(refused(relabelled)).toBeLessThanOrEqual(refused(as));
        },
      ),
    );
  });

  it('with no polls at all, every unobserved moment is ours: not polled', async () => {
    await fc.assert(
      fc.property(intervals, windows, carry, (is, w, c) => {
        const r = unobservedByCause(is, [], w, afirAssessedParts, c);
        expect(r.timeMs.notPolled).toBe(assessAfirData(is, w, EU_AFIR_ART20_DATA_V1).timeMs.unobserved);
      }),
    );
  });
});
