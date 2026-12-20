import { BEHAVIORS, EXPECTED, withReplays } from '@csp/testing';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ftcsr } from '../../src/domain/metrics.ts';
import { countsOf, decided, fold, observe, playBehaviors } from '../support.ts';

const CP = 'CP-PBT';
const behaviors = fc.array(fc.constantFrom(...BEHAVIORS), { minLength: 1, maxLength: 8 });
const version = fc.constantFrom('1.6' as const, '2.0.1' as const);

describe('charging-sessions invariants (property-based, generated driver traces)', () => {
  it('counts exactly one attempt per driver intent, with the expected outcome — under replay chaos', async () => {
    await fc.assert(
      fc.asyncProperty(behaviors, version, fc.integer(), async (bs, v, seed) => {
        const records = await playBehaviors(CP, v, bs);
        const [chaotic] = await fc.sample(withReplays(records), { seed, numRuns: 1 });
        expect(chaotic).toBeDefined();
        const { events } = fold(CP, await observe(chaotic ?? []));
        const attempts = decided(events);
        const expected = bs.flatMap((b) => EXPECTED[b]);

        // No double counting: one decided attempt per expected attempt, and no attempt decided twice.
        expect(attempts).toHaveLength(expected.length);
        expect(new Set(attempts.map((a) => a.id)).size).toBe(attempts.length);
        const started = events.filter((e) => e.type === 'AttemptStarted').length;
        expect(started).toBe(attempts.length);

        // Each outcome matches the injected intent.
        expect(attempts.map((a) => ({ status: a.status, reason: a.failureReason, first: a.first }))).toEqual(
          expected,
        );
      }),
      { numRuns: 60 },
    );
  });

  it('FTCSR stays within [0, 1] and replaying the same input gives identical output', async () => {
    await fc.assert(
      fc.asyncProperty(behaviors, version, async (bs, v) => {
        const observations = await observe(await playBehaviors(CP, v, bs));
        const a = fold(CP, observations);
        const b = fold(CP, observations);
        expect(a).toEqual(b);
        const rate = ftcsr(countsOf(a.events));
        if (rate !== null) {
          expect(rate).toBeGreaterThanOrEqual(0);
          expect(rate).toBeLessThanOrEqual(1);
        }
      }),
      { numRuns: 40 },
    );
  });

  it('session energy never decreases across its lifecycle', async () => {
    await fc.assert(
      fc.asyncProperty(behaviors, version, async (bs, v) => {
        const { events } = fold(CP, await observe(await playBehaviors(CP, v, bs)));
        const last = new Map<string, number>();
        for (const e of events) {
          if (e.type !== 'SessionStarted' && e.type !== 'SessionEnded') continue;
          const prev = last.get(e.session.id) ?? 0;
          expect(e.session.energyWh).toBeGreaterThanOrEqual(prev);
          last.set(e.session.id, e.session.energyWh);
        }
      }),
      { numRuns: 40 },
    );
  });
});
