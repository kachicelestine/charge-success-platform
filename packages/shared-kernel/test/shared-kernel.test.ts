import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ChargerId, Duration, fnv1a64, Instant, seededRng, unwrap } from '../src/index.ts';

describe('ChargerId', () => {
  it('accepts OCPP identities and rejects unsafe ones', () => {
    expect(ChargerId('CP-001').ok).toBe(true);
    expect(ChargerId('site:lagos|evse@1.2').ok).toBe(true);
    expect(ChargerId('').ok).toBe(false);
    expect(ChargerId('a/b').ok).toBe(false);
    expect(ChargerId('x'.repeat(49)).ok).toBe(false);
  });
});

describe('seededRng', () => {
  it('is deterministic for a seed', async () => {
    await fc.assert(
      fc.property(fc.integer(), (seed: number) => {
        const a = seededRng(seed);
        const b = seededRng(seed);
        for (let i = 0; i < 20; i++) expect(a.next()).toBe(b.next());
      }),
    );
  });

  it('int stays within bounds', async () => {
    await fc.assert(
      fc.property(
        fc.integer(),
        fc.integer({ min: -1000, max: 1000 }),
        fc.nat(1000),
        (seed: number, min: number, span: number) => {
          const r = seededRng(seed);
          const v = r.int(min, min + span);
          expect(v).toBeGreaterThanOrEqual(min);
          expect(v).toBeLessThanOrEqual(min + span);
        },
      ),
    );
  });
});

describe('time', () => {
  it('parses RFC 3339 and round-trips', () => {
    const t = unwrap(Instant.parse('2026-01-05T08:00:00.000Z'));
    expect(Instant.toIso(t)).toBe('2026-01-05T08:00:00.000Z');
    expect(Duration.between(t, Instant.plus(t, Duration.minutes(2)))).toBe(120_000);
  });

  it('rejects negative durations', () => {
    expect(() => Duration.ms(-1)).toThrow(RangeError);
  });
});

describe('fnv1a64', () => {
  it('is stable and 16 hex chars', () => {
    expect(fnv1a64('CP-001|42|in')).toBe(fnv1a64('CP-001|42|in'));
    expect(fnv1a64('a')).not.toBe(fnv1a64('b'));
    expect(fnv1a64('anything')).toMatch(/^[0-9a-f]{16}$/);
  });
});
