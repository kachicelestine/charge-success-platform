import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_POLL_SCHEDULE, nextPollDelayMs } from '../../src/domain/poll-schedule.ts';
import { describeStatus, toPublishedStatus } from '../../src/domain/published-status.ts';

describe('published status', () => {
  it.each([
    ['AVAILABLE', 'Available'],
    ['BLOCKED', 'Blocked'],
    ['CHARGING', 'Charging'],
    ['INOPERATIVE', 'Inoperative'],
    ['OUTOFORDER', 'OutOfOrder'],
    ['PLANNED', 'Planned'],
    ['REMOVED', 'Removed'],
    ['RESERVED', 'Reserved'],
    ['UNKNOWN', 'Unknown'],
  ])('reads the OCPI 2.2.1 value %s', (raw, status) => {
    expect(toPublishedStatus(raw)).toEqual({ kind: 'Ocpi', status });
  });

  it.each(['WORKING', 'FAULTED', 'Available', 'OUT_OF_ORDER', 'toString', '__proto__', ''])(
    'keeps %j unrecognised instead of guessing',
    (raw) => {
      expect(toPublishedStatus(raw)).toEqual({ kind: 'Unrecognised', raw });
    },
  );

  it('describes statuses for metrics, marking unrecognised ones', () => {
    expect(describeStatus(toPublishedStatus('OUTOFORDER'))).toBe('OutOfOrder');
    expect(describeStatus(toPublishedStatus('WORKING'))).toBe('?WORKING');
  });
});

describe('poll schedule', () => {
  const FIVE_MIN = 300_000;

  it('polls at the interval, give or take the jitter', () => {
    expect(nextPollDelayMs(FIVE_MIN, 0, null, 0.5)).toBe(FIVE_MIN);
    expect(nextPollDelayMs(FIVE_MIN, 0, null, 0)).toBe(270_000);
    expect(nextPollDelayMs(FIVE_MIN, 0, null, 0.999_999)).toBeLessThanOrEqual(330_000);
  });

  it('backs off exponentially after failures, up to the cap', () => {
    expect(nextPollDelayMs(FIVE_MIN, 1, null, 0.5)).toBe(2 * FIVE_MIN);
    expect(nextPollDelayMs(FIVE_MIN, 3, null, 0.5)).toBe(8 * FIVE_MIN);
    expect(nextPollDelayMs(FIVE_MIN, 40, null, 0.5)).toBe(DEFAULT_POLL_SCHEDULE.maxBackoffMs);
  });

  it("never polls sooner than the server's Retry-After", () => {
    expect(nextPollDelayMs(FIVE_MIN, 1, 3_600_000, 0)).toBe(3_600_000);
  });

  it('the cap holds after jitter; a longer interval or Retry-After still wins', () => {
    expect(nextPollDelayMs(FIVE_MIN, 40, null, 0.9)).toBe(DEFAULT_POLL_SCHEDULE.maxBackoffMs);
    expect(nextPollDelayMs(10 * 3_600_000, 3, null, 0.5)).toBe(10 * 3_600_000);
    expect(nextPollDelayMs(FIVE_MIN, 40, 30 * 86_400_000, 0.9)).toBe(30 * 86_400_000);
  });

  it('is never shorter than the interval minus jitter, nor than one second, nor longer than the cap allows', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 86_400_000 }),
        fc.nat(50),
        fc.option(fc.nat(10_000_000), { nil: null }),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        (interval, failures, retryAfter, r) => {
          const d = nextPollDelayMs(interval, failures, retryAfter, r);
          expect(d).toBeGreaterThanOrEqual(Math.max(1_000, retryAfter ?? 0, Math.floor(interval * 0.9)));
          const longest = Math.max(
            DEFAULT_POLL_SCHEDULE.maxBackoffMs,
            interval * 1.1,
            retryAfter ?? 0,
            1_000,
          );
          expect(d).toBeLessThanOrEqual(Math.round(longest));
          expect(Number.isInteger(d)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });
});
