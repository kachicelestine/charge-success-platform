import type { ChargerId, Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HealthObservation } from '../../src/domain/observation.ts';
import {
  accrue,
  applyHealthObservation,
  emptyStationHealth,
  type StationHealth,
} from '../../src/domain/station-health.ts';
import { addTime, neviUptime, zeroTime } from '../../src/domain/uptime.ts';

const T0 = Date.parse('2026-01-05T22:00:00.000Z');
const H = 3_600_000;
const run = (obs: readonly HealthObservation[]) => {
  let s: StationHealth = emptyStationHealth('CP-H' as ChargerId);
  let total = zeroTime;
  for (const o of obs) {
    const r = applyHealthObservation(s, o);
    s = r.state;
    for (const a of r.accruals) total = addTime(total, a.time);
  }
  return { s, total };
};
const at = (ms: number) => ms as Instant;

describe('StationHealth', () => {
  it('reports 99%+ uptime for a port that reports Available while drivers fail (the core paradox)', () => {
    const { total } = run([
      { seq: 1, at: at(T0), kind: 'Connected' },
      { seq: 2, at: at(T0), kind: 'StatusReported', evseId: 1, availability: 'Available' },
      { seq: 3, at: at(T0 + 99 * H), kind: 'StatusReported', evseId: 1, availability: 'Faulted' },
      { seq: 4, at: at(T0 + 100 * H), kind: 'StatusReported', evseId: 1, availability: 'Available' },
      { seq: 5, at: at(T0 + 100 * H), kind: 'TimeAdvanced' },
    ]);
    expect(total.upMs).toBe(99 * H);
    expect(total.downMs).toBe(H);
    expect(neviUptime(total)).toBeCloseTo(99, 6);
  });

  it('counts disconnection as outage and splits time at UTC midnight', () => {
    expect(accrue(1, 'Up', T0, T0 + 4 * H).map((a) => [a.day, a.time.upMs])).toEqual([
      ['2026-01-05', 2 * H],
      ['2026-01-06', 2 * H],
    ]);
    const { total } = run([
      { seq: 1, at: at(T0), kind: 'StatusReported', evseId: 1, availability: 'Available' },
      { seq: 2, at: at(T0 + H), kind: 'Disconnected' },
      { seq: 3, at: at(T0 + 2 * H), kind: 'Connected' },
      { seq: 4, at: at(T0 + 3 * H), kind: 'TimeAdvanced' },
    ]);
    expect(total).toMatchObject({ upMs: 2 * H, offlineMs: H, downMs: 0 });
  });

  it('a station-level fault takes every port down', () => {
    const { s } = run([
      { seq: 1, at: at(T0), kind: 'StatusReported', evseId: 1, availability: 'Available' },
      { seq: 2, at: at(T0), kind: 'StatusReported', evseId: 2, availability: 'Occupied' },
      { seq: 3, at: at(T0 + H), kind: 'StatusReported', evseId: 0, availability: 'Faulted' },
    ]);
    expect(s.ports.map((p) => p.state)).toEqual(['Down', 'Down']);
  });

  it('accrues every elapsed millisecond to exactly one state (property)', async () => {
    const step = fc.record({
      dt: fc.integer({ min: 0, max: 6 * H }),
      kind: fc.constantFrom('StatusReported', 'Connected', 'Disconnected', 'TimeAdvanced'),
      evseId: fc.integer({ min: 0, max: 2 }),
      availability: fc.constantFrom('Available', 'Occupied', 'Reserved', 'Unavailable', 'Faulted'),
    });
    await fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 40 }), (steps) => {
        let t = T0;
        const obs: HealthObservation[] = steps.map((st, i) => {
          t += st.dt;
          const base = { seq: i + 1, at: at(t) };
          return st.kind === 'StatusReported'
            ? { ...base, kind: 'StatusReported', evseId: st.evseId, availability: st.availability as never }
            : { ...base, kind: st.kind as 'Connected' };
        });
        let s: StationHealth = emptyStationHealth('CP-P' as ChargerId);
        const perPort = new Map<number, number>();
        const firstSeen = new Map<number, number>();
        for (const o of obs) {
          const r = applyHealthObservation(s, o);
          for (const p of r.state.ports) if (!firstSeen.has(p.evseId)) firstSeen.set(p.evseId, p.since);
          for (const a of r.accruals) {
            const ms = a.time.upMs + a.time.downMs + a.time.offlineMs + a.time.unknownMs;
            perPort.set(a.evseId, (perPort.get(a.evseId) ?? 0) + ms);
          }
          s = r.state;
        }
        for (const [evse, ms] of perPort) expect(ms).toBe((s.clock ?? 0) - (firstSeen.get(evse) ?? 0));
        const u = neviUptime(
          [...perPort.keys()].length
            ? { upMs: 1, downMs: 0, offlineMs: 0, unknownMs: 0, excludedMs: 0 }
            : zeroTime,
        );
        expect(u === null || (u >= 0 && u <= 100)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('ignores replays', () => {
    const o: HealthObservation = { seq: 1, at: at(T0), kind: 'Connected' };
    const once = applyHealthObservation(emptyStationHealth('CP-R' as ChargerId), o);
    expect(applyHealthObservation(once.state, o)).toEqual({ state: once.state, accruals: [], events: [] });
  });
});
