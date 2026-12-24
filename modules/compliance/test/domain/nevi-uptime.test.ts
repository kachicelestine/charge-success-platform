import type { Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assessNeviUptime,
  COUNTED_REASONS,
  type FailureCase,
  type FaultDomain,
  neviPct,
  type OutageSegment,
  type PortTime,
  US_NEVI_680_116_V1,
} from '../../src/domain/nevi-uptime.ts';

const MIN = 60_000;
const DAY = 1440 * MIN;
const T0 = Date.parse('2026-03-02T00:00:00.000Z');
const at = (min: number) => (T0 + min * MIN) as Instant;
const WINDOW = { from: at(0), to: at(1440) };

const segment = (o: Partial<OutageSegment> & { startMin: number; endMin: number | null }): OutageSegment => ({
  chargerId: 'CP-1',
  evseId: 1,
  state: 'Down',
  stationWide: false,
  previous: 'Up',
  startedAt: at(o.startMin),
  startedSeq: o.startMin * 10,
  endedAt: o.endMin === null ? null : at(o.endMin),
  endedSeq: o.endMin === null ? null : o.endMin * 10,
  next: o.endMin === null ? null : 'Up',
  ...o,
});

const failure = (
  attemptId: string,
  domain: FaultDomain,
  fromMin: number,
  toMin: number,
  o: Partial<FailureCase> = {},
): FailureCase => ({
  attemptId,
  chargerId: 'CP-1',
  evseId: 1,
  startedAt: at(fromMin),
  decidedAt: at(toMin),
  domain,
  confidence: domain === 'Unknown' ? 'none' : 'direct',
  rule: `${domain.toLowerCase()}.rule`,
  mrecCode: null,
  policyVersion: 'attribution/v2',
  revision: 1,
  evidence: [fromMin * 10 + 1],
  ...o,
});

const port = (evseId: number, outageMin: number): PortTime => ({
  chargerId: 'CP-1',
  evseId,
  upMs: DAY - outageMin * MIN,
  downMs: outageMin * MIN,
  offlineMs: 0,
});

describe('us-nevi-680.116@v1: the worked example (nevi-uptime spec §5)', () => {
  // One charger, two ports, one UTC day. Port 1: a power cut drops the station for 2 minutes while a
  // driver charges; an under-voltage fault takes port 1 down for a minute; a connector fault for 7.
  const segments = [
    segment({ startMin: 600, endMin: 602, state: 'Offline', stationWide: true }),
    segment({ startMin: 600, endMin: 602, state: 'Offline', stationWide: true, evseId: 2 }),
    segment({ startMin: 700, endMin: 701 }),
    segment({ startMin: 800, endMin: 807 }),
  ];
  const cases = [
    failure('a1', 'Power', 595, 603, { rule: 'power.stop-reason', mrecCode: 'CX015' }),
    failure('a2', 'Power', 698, 700, { rule: 'power.fault-code', mrecCode: 'CX006' }),
    failure('a3', 'Charger', 799, 800, { rule: 'charger.fault-code', mrecCode: 'CX001' }),
  ];
  const r = assessNeviUptime(WINDOW, [port(1, 10), port(2, 2)], segments, cases);

  it('excludes the power cut on both ports and the under-voltage, and keeps the connector fault', () => {
    expect(
      r.exclusions.map((e) => [e.evseId, e.category, e.ms / MIN, e.failures.map((f) => f.attemptId)]),
    ).toEqual([
      [1, 'UtilityInterruption', 2, ['a1']],
      [1, 'UtilityInterruption', 1, ['a2']],
      [2, 'UtilityInterruption', 2, ['a1']], // station-wide: the cut took port 2 down too
    ]);
    expect(r.counted).toEqual({
      NoFailureCase: 0,
      NotPowerOrVehicle: 1, // the connector fault is the charger's
      ConflictingAnswers: 0,
      StillOpen: 0,
      NotFollowedByUp: 0,
      AfterAnotherOutage: 0,
    });
  });

  it('computes µ per port and for the fleet, with and without exclusions', () => {
    const [p1, p2] = r.ports;
    expect(p1).toMatchObject({ totalMs: DAY, outageMs: 10 * MIN, excludedMs: 3 * MIN });
    expect(p1?.uptimePct).toBeCloseTo(((1440 - 10) / 1440) * 100, 10); // 99.3056
    expect(p1?.uptimeWithExclusionsPct).toBeCloseTo(((1440 - 7) / 1440) * 100, 10); // 99.5139
    expect(p2?.uptimeWithExclusionsPct).toBe(100);
    expect(r.fleet).toMatchObject({
      ports: 2,
      totalMs: 2 * DAY,
      outageMs: 12 * MIN,
      excludedMs: 5 * MIN,
      excludedMsByCategory: { UtilityInterruption: 5 * MIN, VehicleFault: 0 },
      portsAboveThreshold: 2,
      portsAboveThresholdWithExclusions: 2,
    });
    expect(r.fleet.uptimeWithExclusionsPct).toBeCloseTo(((2880 - 7) / 2880) * 100, 10);
  });

  it('carries the evidence an operator would file: rule, code, policy, revision and charger-event seqs', () => {
    expect(r.exclusions[0]).toMatchObject({
      segment: { state: 'Offline', stationWide: true, startedSeq: 6000, endedSeq: 6020 },
      failures: [
        {
          attemptId: 'a1',
          rule: 'power.stop-reason',
          mrecCode: 'CX015',
          policyVersion: 'attribution/v2',
          revision: 1,
          evidence: [5951],
        },
      ],
    });
  });
});

describe('us-nevi-680.116@v1: what stays counted', () => {
  const one = (segments: OutageSegment[], cases: FailureCase[]) =>
    assessNeviUptime(WINDOW, [port(1, 60), port(2, 60)], segments, cases);

  it('an outage with no failed attempt under way: nothing evidences it', () => {
    const r = one([segment({ startMin: 100, endMin: 160, stationWide: true })], []);
    expect(r.exclusions).toEqual([]);
    expect(r.counted.NoFailureCase).toBe(1);
  });

  it('a Vehicle answer gives VehicleFault; a pattern Power answer, Unknown, Charger and Service give nothing', () => {
    const s = segment({ startMin: 100, endMin: 101 });
    expect(one([s], [failure('v', 'Vehicle', 99, 100)]).exclusions[0]?.category).toBe('VehicleFault');
    for (const c of [
      failure('p', 'Power', 99, 100, { confidence: 'pattern', rule: 'power.supply-exhausted' }),
      failure('u', 'Unknown', 99, 100),
      failure('c', 'Charger', 99, 100),
      failure('s', 'Service', 99, 100),
    ])
      expect(one([s], [c]).counted.NotPowerOrVehicle).toBe(1);
  });

  it('answers that disagree: Power on one port and Charger on another, or Power and Vehicle', () => {
    const s = segment({ startMin: 100, endMin: 102, state: 'Offline', stationWide: true });
    const power = failure('p', 'Power', 99, 103);
    expect(
      one([s], [power, failure('c', 'Charger', 99, 101, { evseId: 2 })]).counted.ConflictingAnswers,
    ).toBe(1);
    expect(
      one([s], [power, failure('v', 'Vehicle', 99, 101, { evseId: 2 })]).counted.ConflictingAnswers,
    ).toBe(1);
    expect(one([s], [power, failure('p2', 'Power', 99, 101, { evseId: 2 })]).exclusions).toHaveLength(1);
  });

  it("an outage that hasn't ended, or that ends in another outage state, isn't shown to come back", () => {
    const power = failure('p', 'Power', 99, 103);
    expect(one([segment({ startMin: 100, endMin: null })], [power]).counted.StillOpen).toBe(1);
    expect(
      one(
        [segment({ startMin: 100, endMin: 102, state: 'Offline', stationWide: true, next: 'Down' })],
        [power],
      ).counted.NotFollowedByUp,
    ).toBe(1);
  });

  it('a chain of outage states is one outage: neither part is excluded on evidence about where it began', () => {
    // A power cut takes the station offline; it reboots faulted, then recovers. One direct Power case
    // is about both segments, yet nothing shows the port would have worked once the power returned.
    const power = failure('p', 'Power', 99, 103);
    const r = one(
      [
        segment({ startMin: 100, endMin: 102, state: 'Offline', stationWide: true, next: 'Down' }),
        segment({ startMin: 102, endMin: 105, previous: 'Offline' }),
      ],
      [power],
    );
    expect(r.exclusions).toEqual([]);
    expect(r.counted).toMatchObject({ NotFollowedByUp: 1, AfterAnotherOutage: 1 });
    // The same Down segment, reached from Up, is excluded.
    expect(
      one([segment({ startMin: 102, endMin: 105 })], [failure('p', 'Power', 101, 103)]).exclusions,
    ).toHaveLength(1);
  });

  it("a port outage is about its own port's attempts only; a station-wide one about any port's", () => {
    const other = failure('p', 'Power', 99, 103, { evseId: 2 });
    expect(one([segment({ startMin: 100, endMin: 101 })], [other]).counted.NoFailureCase).toBe(1);
    expect(
      one([segment({ startMin: 100, endMin: 101, stationWide: true })], [other]).exclusions,
    ).toHaveLength(1);
  });

  it("an outage that starts at the attempt's start or decision counts as during it; a minute outside doesn't", () => {
    const s = segment({ startMin: 100, endMin: 101 });
    expect(one([s], [failure('p', 'Power', 100, 105)]).exclusions).toHaveLength(1);
    expect(one([s], [failure('p', 'Power', 90, 100)]).exclusions).toHaveLength(1);
    expect(one([s], [failure('p', 'Power', 101, 105)]).counted.NoFailureCase).toBe(1);
    expect(one([s], [failure('p', 'Power', 90, 99)]).counted.NoFailureCase).toBe(1);
    expect(one([s], [failure('p', 'Power', 99, 105, { chargerId: 'CP-2' })]).counted.NoFailureCase).toBe(1);
  });

  it('clips a segment to the window, and ignores one that only touches it', () => {
    const power = failure('p', 'Power', -5, 30);
    const r = one(
      [segment({ startMin: -2, endMin: 20, stationWide: true }), segment({ startMin: 1440, endMin: 1450 })],
      [power],
    );
    expect(r.exclusions.map((e) => [e.from, e.to, e.ms / MIN])).toEqual([[at(0), at(20), 20]]);
    expect(Object.values(r.counted).reduce((a, b) => a + b, 0)).toBe(0);
  });
});

describe('us-nevi-680.116@v1: the threshold', () => {
  it('is above 97%, not at it; a port with no observed time has no figure', () => {
    expect(US_NEVI_680_116_V1.thresholdPct).toBe(97);
    const exactly = { chargerId: 'CP-1', evseId: 1, upMs: 97, downMs: 3, offlineMs: 0 };
    const r = assessNeviUptime(WINDOW, [exactly, { ...exactly, evseId: 2, upMs: 0, downMs: 0 }], [], []);
    expect(r.ports.map((p) => [p.uptimePct, p.aboveThreshold])).toEqual([
      [97, false],
      [null, null],
    ]);
    expect(neviPct(0, 0, 0)).toBeNull();
    expect(neviPct(100, 10, 50)).toBe(100); // never more excluded than outage
  });
});

describe('us-nevi-680.116@v1: properties', () => {
  // Each port gets a run of segments that never overlap; the port's time is consistent with them.
  const DOMAINS: FaultDomain[] = ['Vehicle', 'Charger', 'Power', 'Service', 'Unknown'];
  const scenario = fc
    .record({
      ports: fc.integer({ min: 1, max: 3 }),
      runs: fc.array(
        fc.record({
          evseId: fc.integer({ min: 1, max: 3 }),
          gap: fc.integer({ min: 0, max: 200 }),
          len: fc.integer({ min: 0, max: 120 }),
          state: fc.constantFrom('Down' as const, 'Offline' as const),
          stationWide: fc.boolean(),
          open: fc.boolean(),
          next: fc.constantFrom('Up' as const, 'Down' as const, 'Offline' as const),
          previous: fc.constantFrom('Up' as const, 'Down' as const, 'Offline' as const, 'Unknown' as const),
        }),
        { maxLength: 12 },
      ),
      cases: fc.array(
        fc.record({
          evseId: fc.integer({ min: 0, max: 3 }),
          from: fc.integer({ min: -60, max: 1500 }),
          len: fc.integer({ min: 0, max: 30 }),
          domain: fc.constantFrom(...DOMAINS),
          confidence: fc.constantFrom('direct' as const, 'pattern' as const, 'none' as const),
        }),
        { maxLength: 12 },
      ),
    })
    .map(({ ports, runs, cases }) => {
      const cursor = new Map<number, number>();
      const segments: OutageSegment[] = [];
      for (const [i, r] of runs.entries()) {
        const evseId = ((r.evseId - 1) % ports) + 1;
        const start = (cursor.get(evseId) ?? -30) + r.gap;
        const end = start + r.len;
        if (cursor.get(evseId) === Number.POSITIVE_INFINITY) continue; // an open segment is the last
        segments.push(
          segment({
            evseId,
            startMin: start,
            endMin: r.open ? null : end,
            state: r.state,
            stationWide: r.stationWide,
            previous: r.previous,
            startedSeq: i + 1,
            ...(r.open ? {} : { next: r.next }),
          }),
        );
        cursor.set(evseId, r.open ? Number.POSITIVE_INFINITY : end);
      }
      const outageIn = (evseId: number) =>
        segments
          .filter((s) => s.evseId === evseId)
          .reduce(
            (t, s) =>
              t +
              Math.max(0, Math.min(s.endedAt ?? WINDOW.to, WINDOW.to) - Math.max(s.startedAt, WINDOW.from)),
            0,
          );
      const portTimes: PortTime[] = Array.from({ length: ports }, (_, k) => {
        const o = outageIn(k + 1);
        return { chargerId: 'CP-1', evseId: k + 1, upMs: DAY - o, downMs: o, offlineMs: 0 };
      });
      const failures = cases.map((c, i) =>
        failure(`a${i}`, c.domain, c.from, c.from + c.len, { evseId: c.evseId, confidence: c.confidence }),
      );
      return { portTimes, segments, failures };
    });

  it('never excludes more than the outage, never overlaps, and every exclusion is evidenced directly', () => {
    fc.assert(
      fc.property(scenario, ({ portTimes, segments, failures }) => {
        const r = assessNeviUptime(WINDOW, portTimes, segments, failures);
        for (const p of r.ports) {
          expect(p.excludedMs).toBeLessThanOrEqual(p.outageMs);
          if (p.uptimePct !== null)
            expect(p.uptimeWithExclusionsPct ?? 0).toBeGreaterThanOrEqual(p.uptimePct);
          const mine = r.exclusions.filter((e) => e.evseId === p.evseId);
          for (let i = 1; i < mine.length; i++)
            expect(mine[i]?.from ?? 0).toBeGreaterThanOrEqual(mine[i - 1]?.to ?? 0);
        }
        const byId = new Map(failures.map((f) => [f.attemptId, f]));
        const bySeq = new Map(segments.map((s) => [s.startedSeq, s]));
        for (const e of r.exclusions) {
          expect(e.failures.length).toBeGreaterThan(0);
          // The whole outage: it came from no other outage state and went straight back to Up.
          expect(['Up', 'Unknown']).toContain(bySeq.get(e.segment.startedSeq)?.previous);
          expect(bySeq.get(e.segment.startedSeq)?.next).toBe('Up');
          for (const ref of e.failures) {
            const f = byId.get(ref.attemptId);
            expect(f?.confidence).toBe('direct');
            expect(US_NEVI_680_116_V1.categoryOf[f?.domain ?? 'Unknown']).toBe(e.category);
          }
        }
        // Every segment inside the window is either excluded or counted with a reason.
        const inside = segments.filter(
          (s) => Math.min(s.endedAt ?? WINDOW.to, WINDOW.to) > Math.max(s.startedAt, WINDOW.from),
        ).length;
        const countedTotal = COUNTED_REASONS.reduce((t, k) => t + r.counted[k], 0);
        expect(r.exclusions.length + countedTotal).toBe(inside);
        expect(
          r.fleet.excludedMsByCategory.UtilityInterruption + r.fleet.excludedMsByCategory.VehicleFault,
        ).toBe(r.fleet.excludedMs);
      }),
    );
  });

  it("doesn't depend on the order its inputs arrive in", () => {
    fc.assert(
      fc.property(scenario, fc.integer(), ({ portTimes, segments, failures }, seed) => {
        const shuffle = <T>(xs: readonly T[]) =>
          [...xs]
            .map((x, i) => ({ x, k: Math.sin(seed + i) }))
            .sort((a, b) => a.k - b.k)
            .map((p) => p.x);
        expect(assessNeviUptime(WINDOW, shuffle(portTimes), shuffle(segments), shuffle(failures))).toEqual(
          assessNeviUptime(WINDOW, portTimes, segments, failures),
        );
      }),
    );
  });
});
