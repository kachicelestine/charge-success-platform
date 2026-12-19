import { offlineCharger, withReplays, withRetransmissions } from '@csp/testing';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { run, semantic, shiftReceiveClock } from '../support.ts';

const CP = 'CP-PROP';

/** A realistic 1.6 trace: several sessions, faults, rejected tokens, a reconnect. */
const buildTrace = async (version: '1.6' | '2.0.1') => {
  const sim = offlineCharger({ chargerId: CP, version, start: '2026-01-05T00:00:00.000Z' });
  const c = sim.charger;
  await c.connect();
  await c.boot();
  for (let i = 0; i < 4; i++) {
    c.advance(10 * 60_000);
    await c.status(1, 'Preparing');
    const token = i === 1 ? 'BLOCKED-1' : `TAG-${i}`;
    const auth = await c.authorize(token);
    if (auth !== 'Accepted') {
      await c.status(1, 'Available');
      continue;
    }
    await c.startTransaction(1, token, i * 10_000);
    for (let m = 1; m <= 3; m++) {
      c.advance(60_000);
      await c.meter(1, { energyWh: i * 10_000 + m * 800, powerW: 48_000, voltageV: 228 });
    }
    await c.stopTransaction(1, i * 10_000 + 2_400);
    await c.status(1, 'Available');
  }
  await c.disconnect(1006, 'network');
  await c.connect();
  await c.heartbeat();
  return sim.recorder.records;
};

describe('FrameStream invariants (property-based)', () => {
  for (const version of ['1.6', '2.0.1'] as const) {
    it(`${version}: replays never change the published stream (at-most-once application)`, async () => {
      const records = await buildTrace(version);
      const baseline = run(CP, records).events;
      await fc.assert(
        fc.property(withReplays(records), (chaotic) => {
          expect(run(CP, chaotic).events).toEqual(baseline);
        }),
        { numRuns: 200 },
      );
    });

    it(`${version}: retransmitted calls are accepted once`, async () => {
      const records = await buildTrace(version);
      const baseline = semantic(run(CP, records).events);
      await fc.assert(
        fc.property(withRetransmissions(records), (chaotic) => {
          expect(semantic(run(CP, chaotic).events)).toEqual(baseline);
        }),
        { numRuns: 200 },
      );
    });

    it(`${version}: output is deterministic and seq is gap-free`, async () => {
      const records = await buildTrace(version);
      const a = run(CP, records).events;
      const b = run(CP, records).events;
      expect(a).toEqual(b);
      expect(a.map((e) => e.seq)).toEqual(a.map((_, i) => i + 1));
    });

    it(`${version}: a clean trace raises no data-quality notes`, async () => {
      expect(run(CP, await buildTrace(version)).notes).toEqual([]);
    });

    // Invariant 6. The receive clock only maps timestamp-less messages onto the charger's
    // timeline, so a gateway clock off by any constant (or a charger clock off by any constant:
    // a reset RTC, an accelerated simulation) changes no event a downstream context sees.
    it(`${version}: events do not depend on the offset between charger and receive clocks`, async () => {
      const records = await buildTrace(version);
      const baseline = run(CP, records);
      const tenYears = 10 * 365 * 86_400_000;
      await fc.assert(
        fc.property(fc.integer({ min: -tenYears, max: tenYears }), (deltaMs) => {
          const shifted = run(CP, shiftReceiveClock(records, deltaMs));
          expect(semantic(shifted.events)).toEqual(semantic(baseline.events));
          expect(shifted.notes).toEqual(baseline.notes);
        }),
        { numRuns: 100 },
      );
    });
  }
});
