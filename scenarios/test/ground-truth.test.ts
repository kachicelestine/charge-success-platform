import {
  ATTRIBUTION_POLICY_V2,
  type AttributionPolicy,
  createDiagnosisAttemptsHandler,
  createDiagnosisChargerEventsHandler,
  createDiagnosisSignalsHandler,
  diagnose,
  diagnosisQueries,
  flushAll,
  InMemoryDiagnosisStore,
} from '@csp/diagnostics';
import { createContractValidator } from '@csp/event-contracts';
import { toChargerEventV1 } from '@csp/ocpp-ingestion';
import {
  BEHAVIORS,
  type Behavior,
  EXPECTED,
  idle,
  offlineCharger,
  perform,
  type SimVersion,
} from '@csp/testing';
import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTION_TARGETS,
  checkAttempts,
  expectedAnswer,
  type FailingBehavior,
  gradeAttribution,
  gradeNevi,
  gradePowerSignals,
  isFailing,
  LABELS,
  type ObservedAttempt,
  type ObservedFailure,
  type ObservedSession,
  summariseTruth,
  type TruthRow,
  TWINS,
} from '../src/ground-truth/index.ts';
import { type ManifestEntry, MIXED_FAULTS, POWER_LIMITED, planFleet, playOffline } from '../src/index.ts';

const VERSIONS: readonly SimVersion[] = ['1.6', '2.0.1'];

/**
 * Everything one behaviour puts on the wire, from the same starting state. Card tokens are blanked:
 * the pipeline only ever sees them hashed, and the hash is unique per intent, so a token's text is
 * no evidence.
 */
const wire = async (b: Behavior, version: SimVersion): Promise<string[]> => {
  const sim = offlineCharger({ chargerId: 'SIM-TWIN', version, start: '2026-03-02T08:00:00.000Z' });
  const c = sim.charger;
  const ctx = { meterWh: 10_000, n: 0 };
  await c.connect();
  await c.boot();
  await c.status(1, 'Available');
  await perform(c, 1, b, ctx);
  await idle(c, 1, ctx, 20);
  return sim.recorder.records.map((r) =>
    JSON.stringify(
      r.kind === 'Frame' ? { ...r, raw: r.raw.replace(/"(idTag|idToken)":"[^"]*"/g, '"$1":"*"') } : r,
    ),
  );
};

/** The raw OCPP frames one behaviour sends, as text. */
const frames = async (b: Behavior, version: SimVersion): Promise<string> => {
  const sim = offlineCharger({ chargerId: 'SIM-EVIDENCE', version, start: '2026-03-02T08:00:00.000Z' });
  await sim.charger.connect();
  await sim.charger.boot();
  await perform(sim.charger, 1, b, { meterWh: 10_000, n: 0 });
  return sim.recorder.records.flatMap((r) => (r.kind === 'Frame' ? [r.raw] : [])).join('\n');
};

/** What decides each fault, per version: the spec's evidence table (docs/specs/ground-truth.md). */
const EVIDENCE: readonly (readonly [FailingBehavior, SimVersion, readonly string[]])[] = [
  ['connectorFault', '1.6', ['"errorCode":"ConnectorLockFailure"', '"vendorErrorCode":"CX001"']],
  ['connectorFault', '2.0.1', ['"techCode":"CX001"', '"connectorStatus":"Faulted"']],
  ['overheat', '1.6', ['"errorCode":"HighTemperature"', '"vendorErrorCode":"CX003"']],
  ['overheat', '2.0.1', ['"techCode":"CX003"', '"connectorStatus":"Faulted"']],
  ['firmwareCrash', '1.6', ['"reason":"Reboot"']],
  ['firmwareCrash', '2.0.1', ['"reason":"Watchdog"', '"stoppedReason":"Reboot"']],
  [
    'powerModuleFailure',
    '2.0.1',
    ['"chargingState":"SuspendedEVSE"', '"value":50000,"measurand":"Power.Offered"'],
  ],
  // The charger offered nothing: a drained site battery, not a broken power module, which offers its rating.
  ['siteDepleted', '1.6', ['"value":"0.0","measurand":"Power.Offered"']],
  ['siteDepleted', '2.0.1', ['"chargingState":"SuspendedEVSE"', '"value":0,"measurand":"Power.Offered"']],
  ['powerLoss', '1.6', ['"reason":"PowerLoss"']],
  ['powerLoss', '2.0.1', ['"stoppedReason":"PowerLoss"', '"triggerReason":"AbnormalCondition"']],
  ['undervoltage', '1.6', ['"errorCode":"UnderVoltage"', '"vendorErrorCode":"CX006"', '"value":"196.0"']],
  ['undervoltage', '2.0.1', ['"techCode":"CX006"', '"stoppedReason":"PowerQuality"', '"value":196']],
  ['evRefusal', '1.6', ['"status":"SuspendedEV"']],
  ['evRefusal', '2.0.1', ['"chargingState":"SuspendedEV"', '"stoppedReason":"StoppedByEV"']],
  ['noEnergy', '2.0.1', ['"chargingState":"SuspendedEV"']],
  ['authTimeout', '1.6', ['"idTag":"NORESP-1"']],
];

const failing = BEHAVIORS.filter(isFailing);
const declaredTwins = (a: FailingBehavior, b: FailingBehavior, v: SimVersion) =>
  TWINS.some((t) => t.versions.includes(v) && t.behaviors.includes(a) && t.behaviors.includes(b));

describe('ground truth: hidden fault labels', () => {
  it('labels exactly the behaviours that fail an attempt', () => {
    for (const b of BEHAVIORS) expect(isFailing(b)).toBe(EXPECTED[b].some((e) => e.status === 'Failed'));
    expect(Object.keys(LABELS).sort()).toEqual([...failing].sort());
  });

  it('covers all four domains with at least one fault the evidence decides, in both versions', () => {
    for (const v of VERSIONS) {
      const decided = new Set(failing.map((b) => expectedAnswer(b, v)).filter((a) => a !== 'Unknown'));
      expect([...decided].sort()).toEqual(['Charger', 'Power', 'Service', 'Vehicle']);
    }
  });

  it.each(TWINS.flatMap((t) => t.versions.map((v) => [t.behaviors.join(' = '), v, t.behaviors] as const)))(
    'evidence twins %s put identical frames on the wire in OCPP %s',
    async (_, v, behaviors) => {
      const [first, ...rest] = await Promise.all(behaviors.map((b) => wire(b, v)));
      expect(first?.length).toBeGreaterThan(4);
      for (const other of rest) expect(other).toEqual(first);
    },
  );

  it('has no undeclared twins: any two faults with different domains differ on the wire', async () => {
    for (const v of VERSIONS) {
      const frames = new Map<FailingBehavior, string>();
      for (const b of failing) frames.set(b, (await wire(b, v)).join('\n'));
      for (const a of failing)
        for (const b of failing) {
          if (a >= b || LABELS[a].domain === LABELS[b].domain) continue;
          const identical = frames.get(a) === frames.get(b);
          expect({ pair: `${a}/${b}`, v, identical }).toEqual({
            pair: `${a}/${b}`,
            v,
            identical: declaredTwins(a, b, v),
          });
        }
    }
  });

  it.each(EVIDENCE)('%s in OCPP %s sends the evidence that decides it', async (b, v, needles) => {
    const text = await frames(b, v);
    for (const needle of needles) expect(text).toContain(needle);
  });

  it('expects Unknown exactly where twins with different domains share the evidence', () => {
    expect(VERSIONS.map((v) => expectedAnswer('plugAndLeave', v))).toEqual(['Unknown', 'Unknown']);
    expect(VERSIONS.map((v) => expectedAnswer('chargerCommLost', v))).toEqual(['Unknown', 'Unknown']);
    // 2.0.1 says who held energy back (SuspendedEV / SuspendedEVSE); this 1.6 charger doesn't.
    expect(VERSIONS.map((v) => expectedAnswer('noEnergy', v))).toEqual(['Unknown', 'Vehicle']);
    expect(VERSIONS.map((v) => expectedAnswer('powerModuleFailure', v))).toEqual(['Unknown', 'Charger']);
    // 1.6 has no StoppedByEV, but its SuspendedEV status still decides.
    expect(VERSIONS.map((v) => expectedAnswer('evRefusal', v))).toEqual(['Vehicle', 'Vehicle']);
    expect(VERSIONS.map((v) => expectedAnswer('powerLoss', v))).toEqual(['Power', 'Power']);
    // Power.Offered at 0 tells a drained site battery from a power module failure in both versions.
    expect(VERSIONS.map((v) => expectedAnswer('siteDepleted', v))).toEqual(['Power', 'Power']);
    expect(VERSIONS.map((v) => expectedAnswer('firmwareCrash', v))).toEqual(['Charger', 'Charger']);
  });
});

const entry = (
  over: Partial<ManifestEntry> & Pick<ManifestEntry, 'behavior' | 'from' | 'to'>,
): ManifestEntry => ({
  chargerId: 'SIM-001',
  version: '2.0.1',
  evseId: 1,
  token: null,
  energyWh: 0,
  ...over,
});
let n = 0;
const attempt = (over: Partial<ObservedAttempt> & Pick<ObservedAttempt, 'startedAt'>): ObservedAttempt => ({
  attemptId: `a${++n}`,
  chargerId: 'SIM-001',
  evseId: 1,
  status: 'Failed',
  failureReason: null,
  first: true,
  ...over,
});
const T = (hhmm: string) => `2026-03-02T${hhmm}:00.000Z`;

describe('checkAttempts: grading the pipeline against the manifest', () => {
  it('matches attempts by charger, EVSE and time span, and labels each failed one', () => {
    const manifest = [
      entry({ behavior: 'success', from: T('08:00'), to: T('08:08') }),
      entry({ behavior: 'powerLoss', from: T('09:00'), to: T('09:04'), evseId: 2 }),
    ];
    const observed = [
      attempt({ startedAt: T('08:00'), status: 'Succeeded' }),
      attempt({ startedAt: T('09:00'), evseId: 2, failureReason: 'StationRebooted' }),
    ];
    const { accuracy, truth } = checkAttempts(manifest, observed);
    expect(accuracy).toMatchObject({
      behaviors: 2,
      expected: 2,
      matched: 2,
      wrong: 0,
      missing: 0,
      unexpected: 0,
    });
    expect(truth).toEqual([
      expect.objectContaining({
        attemptId: 'a2',
        behavior: 'powerLoss',
        domain: 'Power',
        answer: 'Power',
        mrec: 'CX015',
      }),
    ]);
  });

  it('accepts a refused tap counted for the station (EVSE 0) on any EVSE of that charger', () => {
    const { accuracy } = checkAttempts(
      [entry({ behavior: 'tapRejectedThenPlug', evseId: 2, from: T('10:00'), to: T('10:01') })],
      [attempt({ startedAt: T('10:00'), evseId: 0, failureReason: 'AuthorizationRejected' })],
    );
    expect(accuracy).toMatchObject({ matched: 1, missing: 0, unexpected: 0 });
  });

  it('tells a wrong outcome, a missed attempt and an extra attempt apart', () => {
    const { accuracy, truth } = checkAttempts(
      [
        entry({ behavior: 'overheat', from: T('08:00'), to: T('08:03') }),
        entry({ behavior: 'evRefusal', from: T('09:00'), to: T('09:03') }),
        entry({ behavior: 'success', from: T('10:00'), to: T('10:08') }),
      ],
      [
        attempt({ startedAt: T('08:00'), failureReason: 'StoppedBeforeThreshold' }), // wrong reason
        attempt({ startedAt: T('10:00'), status: 'Succeeded' }),
        attempt({ startedAt: T('10:05'), status: 'Succeeded', first: false }), // extra, in the span
        attempt({ startedAt: T('12:00') }), // in no span
      ],
    );
    expect(accuracy).toMatchObject({
      expected: 3,
      observed: 4,
      matched: 1,
      wrong: 1,
      missing: 1,
      unexpected: 2,
    });
    expect(accuracy.mismatches.map((m) => m.behavior)).toEqual(['overheat', 'evRefusal', 'success']);
    expect(truth.map((t) => [t.behavior, t.attemptId === null])).toEqual([
      ['overheat', false],
      ['evRefusal', true],
    ]);
  });

  it('grades the first-attempt flag too: a first attempt counted as a retry is wrong', () => {
    const { accuracy } = checkAttempts(
      [entry({ behavior: 'authTimeout', from: T('08:00'), to: T('08:02') })],
      [attempt({ startedAt: T('08:00'), failureReason: 'AuthorizationTimeout', first: false })],
    );
    expect(accuracy).toMatchObject({ matched: 0, wrong: 1 });
  });

  describe('the first-attempt flag of a new driver after a failure at the same station', () => {
    // A failed attempt is decided somewhere inside its behaviour; first-attempt/v1 counts any
    // attempt within 10 minutes of that decision as a retry, whoever makes it (metric spec §5).
    const after = (prior: ManifestEntry, from: string, first: boolean) =>
      checkAttempts(
        [
          prior,
          entry({ behavior: 'authTimeout', evseId: 2, from, to: from.replace(':00.000Z', ':59.000Z') }),
        ],
        [
          ...(prior.behavior === 'retryAfterRejection'
            ? [
                attempt({ startedAt: prior.from, failureReason: 'AuthorizationRejected' }),
                attempt({ startedAt: T('08:02'), status: 'Succeeded', first: false }),
              ]
            : [attempt({ startedAt: prior.from, failureReason: 'ConnectorFaulted' })]),
          attempt({ startedAt: from, evseId: 2, failureReason: 'AuthorizationTimeout', first }),
        ],
      ).accuracy;
    const overheat = entry({ behavior: 'overheat', from: T('08:00'), to: T('08:03') });

    it("is a retry when even the failing behaviour's start is within the window", () => {
      expect(after(overheat, T('08:10'), false)).toMatchObject({ wrong: 0, retryBias: 1, retryUnsure: 0 });
      expect(after(overheat, T('08:10'), true)).toMatchObject({ wrong: 1 });
    });

    it("is a first attempt when even the failing behaviour's end is outside it", () => {
      expect(after(overheat, T('08:14'), true)).toMatchObject({ wrong: 0, retryBias: 0, retryUnsure: 0 });
      expect(after(overheat, T('08:14'), false)).toMatchObject({ wrong: 1 });
    });

    it("accepts either flag when the window's edge falls inside the failing behaviour", () => {
      for (const first of [true, false])
        expect(after(overheat, T('08:12'), first)).toMatchObject({ wrong: 0, retryUnsure: 1 });
    });

    it("never dates the decision by the behaviour's end: a rejection followed by a long charge", () => {
      // The refusal was decided at 08:00; the behaviour ran on to 08:12 with the driver's own retry.
      // A new driver at 08:14 is 2 minutes after its end but 14 after the decision: first fits.
      const rejected = entry({ behavior: 'retryAfterRejection', from: T('08:00'), to: T('08:12') });
      expect(after(rejected, T('08:14'), true)).toMatchObject({ wrong: 0, retryUnsure: 1 });
    });
  });

  it('pairs a retry after a rejection in time order: refused first, then a later success', () => {
    const { accuracy, truth } = checkAttempts(
      [entry({ behavior: 'retryAfterRejection', from: T('08:00'), to: T('08:12') })],
      [
        attempt({ startedAt: T('08:02'), status: 'Succeeded', first: false }),
        attempt({ startedAt: T('08:00'), failureReason: 'AuthorizationRejected' }),
      ],
    );
    expect(accuracy).toMatchObject({ expected: 2, matched: 2 });
    expect(truth).toEqual([expect.objectContaining({ behavior: 'retryAfterRejection', domain: 'Service' })]);
  });

  it('counts the Unknown floor from twins only, per version', () => {
    const { truth } = checkAttempts(
      [
        entry({ behavior: 'noEnergy', version: '1.6', from: T('08:00'), to: T('08:04') }),
        entry({ behavior: 'noEnergy', version: '2.0.1', from: T('09:00'), to: T('09:04') }),
        entry({ behavior: 'plugAndLeave', from: T('10:00'), to: T('10:02') }),
        entry({ behavior: 'undervoltage', from: T('11:00'), to: T('11:02') }),
      ],
      [],
    );
    expect(summariseTruth(truth)).toEqual({
      failedAttempts: 4,
      byDomain: {
        Vehicle: { total: 3, decidable: 1 },
        Charger: { total: 0, decidable: 0 },
        Power: { total: 1, decidable: 1 },
        Service: { total: 0, decidable: 0 },
      },
      unknownFloor: 0.5,
    });
    expect(summariseTruth([]).unknownFloor).toBeNull();
  });
});

describe('gradePowerSignals: supply verdicts against where the batteries are', () => {
  const session = (over: Partial<ObservedSession> & Pick<ObservedSession, 'supply'>): ObservedSession => ({
    chargerId: 'SIM-001',
    evseId: 1,
    startedAt: T('08:00'),
    endedAt: T('08:10'),
    meanOfferedW: 50_000,
    referenceW: 50_000,
    ...over,
  });
  it('splits verdicts by site, finds each turned-away driver, and calls a pattern without a battery false', () => {
    const grade = gradePowerSignals(
      [
        entry({ behavior: 'siteDepleted', from: T('09:00'), to: T('09:04') }),
        entry({ behavior: 'siteDepleted', evseId: 2, from: T('09:05'), to: T('09:09') }),
        entry({ behavior: 'siteDepleted', from: T('11:00'), to: T('11:04') }),
      ],
      new Set(['SIM-001']),
      [
        session({ supply: 'Full' }),
        session({ supply: 'Exhausted', startedAt: T('09:00'), endedAt: T('09:04'), meanOfferedW: 0 }),
        session({
          supply: 'Limited',
          evseId: 2,
          startedAt: T('09:05'),
          endedAt: T('09:09'),
          meanOfferedW: 0,
        }),
        session({ chargerId: 'SIM-002', supply: 'Full', endedAt: T('08:20') }),
        session({
          chargerId: 'SIM-002',
          supply: 'Depleting',
          startedAt: T('10:00'),
          endedAt: T('10:10'),
          meanOfferedW: 25_000,
        }),
      ],
    );
    expect(grade).toEqual({
      sessions: 5,
      battery: { Full: 1, Limited: 1, Depleting: 0, Exhausted: 1, Unknown: 0 },
      grid: { Full: 1, Limited: 0, Depleting: 1, Exhausted: 0, Unknown: 0 },
      turnedAway: 3,
      turnedAwayExhausted: 1,
      // The third has no session summary at all: counted as Unknown, never as a hit.
      turnedAwayOther: { Full: 0, Limited: 1, Depleting: 0, Exhausted: 0, Unknown: 1 },
      falsePatterns: 1,
      // Weighted by duration: (50 kW × 10 + 0 × 4 + 0 × 4) / (50 kW × 18).
      ratio: { battery: 500 / 900, grid: (50 * 20 + 25 * 10) / (50 * 30) },
    });
  });
});

describe('gradeNevi: NEVI exclusions against the faults the simulator played', () => {
  type Segment = Parameters<typeof gradeNevi>[1][number];
  const segment = (over: Partial<Segment> & Pick<Segment, 'startedAt' | 'startedSeq'>): Segment => ({
    chargerId: 'SIM-001',
    evseId: 1,
    stationWide: false,
    ...over,
  });
  type Exclusion = Parameters<typeof gradeNevi>[2][number];
  const exclusion = (s: Segment, category: Exclusion['category'], ms = 60_000): Exclusion => ({
    chargerId: s.chargerId,
    evseId: s.evseId,
    category,
    ms,
    segment: { startedSeq: s.startedSeq },
  });
  const cut = [
    segment({ startedAt: T('09:02'), startedSeq: 10, stationWide: true }),
    segment({ startedAt: T('09:02'), startedSeq: 10, stationWide: true, evseId: 2 }),
  ] as const;
  const refused = segment({ startedAt: T('10:01'), startedSeq: 20 });
  const otherPort = segment({ startedAt: T('10:01'), startedSeq: 21, evseId: 2 });
  const atTheEnd = segment({ startedAt: T('11:00'), startedSeq: 30, stationWide: true });
  const lockFault = segment({ startedAt: T('12:01'), startedSeq: 40 });
  const both = segment({ startedAt: T('13:01'), startedSeq: 50, stationWide: true });
  const manifest = [
    entry({ behavior: 'powerLoss', from: T('09:00'), to: T('09:10') }),
    entry({ behavior: 'evRefusal', from: T('10:00'), to: T('10:02') }),
    entry({ behavior: 'powerLoss', from: T('10:50'), to: T('11:00') }),
    entry({ behavior: 'connectorFault', from: T('12:00'), to: T('12:05') }),
    entry({ behavior: 'powerLoss', from: T('13:00'), to: T('13:05') }),
    entry({ behavior: 'evRefusal', evseId: 2, from: T('13:00'), to: T('13:05') }),
  ];
  const segments = [...cut, refused, otherPort, atTheEnd, lockFault, both];

  it('counts an exclusion right only when its segment began during a fault of the side its category names', () => {
    const grade = gradeNevi(manifest, segments, [
      exclusion(cut[0], 'UtilityInterruption', 120_000),
      exclusion(refused, 'VehicleFault'),
      // Began the instant the power cut ended: the next thing, not the cut.
      exclusion(atTheEnd, 'UtilityInterruption'),
      exclusion(lockFault, 'UtilityInterruption'),
      // A station-wide segment during a power cut on one port and a refused car on the other.
      exclusion(both, 'UtilityInterruption'),
      // No such segment at all.
      exclusion(segment({ startedAt: T('09:02'), startedSeq: 99 }), 'UtilityInterruption'),
    ]);
    expect(grade).toEqual({
      exclusions: 6,
      excludedMs: 120_000 + 5 * 60_000,
      wrong: 4,
      // Both ports of the power cut and the refused car's port; not the other port, which the
      // refusal didn't touch, nor the segments whose faults name no side or two.
      evidencable: 3,
      evidencableExcluded: 2,
    });
  });

  it('calls the right category on the wrong side wrong: a power cut excluded as a vehicle fault', () => {
    expect(gradeNevi(manifest, segments, [exclusion(cut[1], 'VehicleFault')])).toMatchObject({
      wrong: 1,
      evidencableExcluded: 1,
    });
  });

  it('grades nothing to exclude as nothing wrong', () => {
    expect(gradeNevi([], [], [])).toEqual({
      exclusions: 0,
      excludedMs: 0,
      wrong: 0,
      evidencable: 0,
      evidencableExcluded: 0,
    });
  });
});

describe('gradeAttribution: who failed, against the labels', () => {
  const row = (
    attemptId: string | null,
    domain: TruthRow['domain'],
    answer: TruthRow['answer'],
  ): TruthRow => ({
    attemptId,
    chargerId: 'SIM-0001',
    evseId: 1,
    version: '2.0.1',
    behavior: 'powerLoss',
    domain,
    answer,
    mrec: null,
  });
  const seen = (
    attemptId: string,
    domain: ObservedFailure['domain'],
    confidence: ObservedFailure['confidence'] = domain === 'Unknown' ? 'none' : 'direct',
  ): ObservedFailure => ({ attemptId, domain, rule: 'test', confidence });

  it('checks targets on exact counts, not rounded ratios: 9 of 449 is over 2%, 9 of 450 is not', () => {
    const power = (n: number, asCharger: number) => {
      const truth = Array.from({ length: n }, (_, i) => row(`p${i}`, 'Power', 'Power'));
      const failures = truth.map((t, i) => seen(t.attemptId ?? '', i < asCharger ? 'Charger' : 'Power'));
      return gradeAttribution(truth, failures).misses.filter((m) => m.startsWith('power blamed'));
    };
    expect(power(449, 9)).toHaveLength(1);
    expect(power(450, 9)).toEqual([]);
  });

  it('scores precision over what was attributed and recall over every failure of the domain', () => {
    const truth = [
      row('a1', 'Power', 'Power'),
      row('a2', 'Power', 'Power'),
      row('a3', 'Charger', 'Charger'),
      row('a4', 'Vehicle', 'Unknown'), // a twin: Unknown is the right answer, and it still costs recall
      row('a5', 'Vehicle', 'Vehicle'),
    ];
    const g = gradeAttribution(truth, [
      seen('a1', 'Power'),
      seen('a2', 'Charger'), // the costly mistake
      seen('a3', 'Charger'),
      seen('a4', 'Unknown'),
      seen('a5', 'Vehicle'),
      seen('x9', 'Service'), // not an expected failure
    ]);
    expect(g).toMatchObject({
      failed: 5,
      rightAnswer: 4,
      missing: 0,
      extra: 1,
      unknownShare: 0.2,
      powerAsCharger: 0.5,
    });
    expect(g.byDomain.Charger).toEqual({ truth: 1, attributed: 2, correct: 1, precision: 0.5, recall: 1 });
    expect(g.byDomain.Vehicle).toMatchObject({ precision: 1, recall: 0.5 });
    expect(g.byDomain.Service).toMatchObject({ truth: 0, precision: null, recall: null });
    expect(g.matrix.Power).toMatchObject({ Power: 1, Charger: 1 });
    expect(g.meetsTargets).toBe(false);
    expect(g.misses).toEqual([
      'Vehicle recall 0.5 < 0.8',
      'Charger precision 0.5 < 0.9',
      'Power recall 0.5 < 0.8',
      'Unknown share 0.2 > 0.1',
      'power blamed on the charger 0.5 > 0.02',
    ]);
  });

  it('counts a failure with no diagnosis, or one the pipeline missed, as missing: a target miss', () => {
    const g = gradeAttribution(
      [row('a1', 'Service', 'Service'), row(null, 'Service', 'Service')],
      [seen('a1', 'Service')],
    );
    expect(g).toMatchObject({ rightAnswer: 1, missing: 1, meetsTargets: false });
    expect(g.matrix.Service.Missing).toBe(1);
    expect(g.misses).toContain('1 failed attempt(s) without a diagnosis');
  });

  it('meets the targets when every answer is right, and nothing to grade is no miss', () => {
    expect(gradeAttribution([row('a1', 'Power', 'Power')], [seen('a1', 'Power')]).meetsTargets).toBe(true);
    expect(gradeAttribution([], [])).toMatchObject({ failed: 0, unknownShare: null, meetsTargets: true });
    expect(ATTRIBUTION_TARGETS).toEqual({
      precision: 0.9,
      recall: 0.8,
      unknownShare: 0.1,
      powerAsCharger: 0.02,
    });
  });
});

describe('power-limited, end to end: charger-health against the simulated batteries, diagnostics reading them', () => {
  it('judges every driver a drained battery turned away Exhausted, finds no pattern at grid-only sites, and answers each Power', async () => {
    const spec = { ...POWER_LIMITED, chargers: 8, days: 5 };
    const { pipeline, manifest } = await playOffline(spec);
    const to = new Date(Date.parse(spec.start) + spec.days * 86_400_000).toISOString();
    const batteries = new Set(
      planFleet(spec)
        .filter((p) => p.battery)
        .map((p) => p.chargerId),
    );
    expect(batteries.size).toBeGreaterThan(0);
    expect(batteries.size).toBeLessThan(spec.chargers);
    const sessions = await pipeline.queries.power.sessions({ from: spec.start, to, limit: 1_000_000 });
    const grade = gradePowerSignals(manifest, batteries, sessions);
    expect(grade.turnedAway).toBeGreaterThan(0);
    expect(grade.turnedAwayExhausted).toBe(grade.turnedAway);
    expect(grade.falsePatterns).toBe(0);
    expect(grade.grid).toMatchObject({ Limited: 0, Depleting: 0, Exhausted: 0, Unknown: 0 });
    expect(grade.ratio.grid).toBe(1);
    expect(grade.ratio.battery).toBeLessThan(0.95);
    expect(grade.battery.Depleting).toBeGreaterThan(0);
    // Every session that ended has one summary, and every attempt still matches.
    const attempts = await pipeline.queries.charging.attempts({ from: spec.start, to, limit: 1_000_000 });
    const { accuracy, truth } = checkAttempts(manifest, attempts);
    expect(accuracy).toMatchObject({ wrong: 0, missing: 0, unexpected: 0 });
    expect(sessions.length).toBe(pipeline.stores.power.outbox.length);
    // Who failed, under attribution/v2: every driver a drained battery turned away is Power, by the
    // pattern, on both protocol versions; the pattern names nothing else; no power failure is blamed
    // on the charger.
    const failures = await pipeline.queries.diagnosis.failures({ from: spec.start, to, limit: 1_000_000 });
    const byId = new Map(failures.map((f) => [f.attemptId, f]));
    const depleted = truth.filter((t) => t.behavior === 'siteDepleted');
    expect(new Set(depleted.map((t) => t.version))).toEqual(new Set(['1.6', '2.0.1']));
    for (const t of depleted)
      expect(byId.get(t.attemptId ?? '')).toMatchObject({
        domain: 'Power',
        rule: 'power.supply-exhausted',
        confidence: 'pattern',
        nextAction: 'CheckSiteSupply',
        policyVersion: 'attribution/v2',
      });
    const who = gradeAttribution(truth, failures);
    expect(who.pattern).toEqual({ answered: depleted.length, correct: depleted.length });
    expect(who.powerAsCharger).toBe(0);
    expect(who.byDomain.Power.recall).toBe(1);
    // NEVI: every outage a power fault began while a driver was charging is excluded as a utility
    // interruption, and nothing else is.
    const nevi = await pipeline.queries.nevi.uptime({
      fromDay: spec.start.slice(0, 10),
      toDay: to.slice(0, 10),
    });
    if (!nevi.ok) throw new Error('the NEVI report refused the range');
    const ng = gradeNevi(
      manifest,
      await pipeline.queries.health.outages({ from: spec.start, to }),
      nevi.value.exclusions,
    );
    expect(ng.exclusions).toBeGreaterThan(0);
    expect(ng.wrong).toBe(0);
    expect(ng.evidencableExcluded).toBe(ng.evidencable);
    expect(nevi.value.fleet.uptimeWithExclusionsPct ?? 0).toBeGreaterThan(nevi.value.fleet.uptimePct ?? 100);
  }, 180_000);

  it('gives the same answers when the verdicts arrive after everything else: each pattern answer is a revision', async () => {
    // The worst order for diagnostics: charger events, then attempts, then charger-health's verdicts.
    // Every wait runs out, so each drained driver is first answered without its verdict and then
    // reclassified when it comes. The final answers must match the normal run's.
    const spec = { ...POWER_LIMITED, chargers: 6, days: 4 };
    const { pipeline } = await playOffline(spec);
    const contracts = createContractValidator();
    const store = new InMemoryDiagnosisStore();
    const policy: AttributionPolicy = ATTRIBUTION_POLICY_V2;
    const apply = diagnose({ uow: store, policy });
    const relay = async (
      handle: (m: { key: string; value: string }[]) => Promise<unknown>,
      records: readonly { key: string; value: unknown }[],
    ) => {
      for (let i = 0; i < records.length; i += 500)
        await handle(records.slice(i, i + 500).map((m) => ({ key: m.key, value: JSON.stringify(m.value) })));
    };
    await relay(
      createDiagnosisChargerEventsHandler({ apply, contracts }),
      pipeline.stores.ingestion.outbox.map((e) => ({ key: e.chargerId, value: toChargerEventV1(e) })),
    );
    await relay(
      createDiagnosisAttemptsHandler({ apply, contracts }),
      pipeline.stores.sessions.outbox.filter((m) => m.topic === 'attempts.v1'),
    );
    await relay(createDiagnosisSignalsHandler({ apply, contracts }), pipeline.stores.power.outbox);
    expect((await flushAll({ uow: store, policy })()).ok).toBe(true);

    const window = {
      from: spec.start,
      to: new Date(Date.parse(spec.start) + 30 * 86_400_000).toISOString(),
      limit: 1e6,
    };
    const answer = (f: Awaited<ReturnType<typeof pipeline.queries.diagnosis.failures>>[number]) =>
      [f.attemptId, f.domain, f.unknownReason, f.confidence, f.mrecCode, f.rule, f.nextAction].join('|');
    const normal = await pipeline.queries.diagnosis.failures(window);
    const late = await diagnosisQueries(store).failures(window);
    expect(late.map(answer).sort()).toEqual(normal.map(answer).sort());
    const patterns = late.filter((f) => f.rule === 'power.supply-exhausted');
    expect(patterns.length).toBeGreaterThan(0);
    expect(patterns.every((f) => f.revision === 2)).toBe(true);
    expect(normal.every((f) => f.revision === 1)).toBe(true);
  }, 180_000);
});

describe('mixed-faults, end to end through the real bounded contexts', () => {
  it('counts every expected attempt with the expected outcome, and every domain has failures to grade', async () => {
    const spec = { ...MIXED_FAULTS, chargers: 10, days: 4 };
    const { pipeline, manifest } = await playOffline(spec);
    const to = new Date(Date.parse(spec.start) + spec.days * 86_400_000).toISOString();
    const observed = await pipeline.queries.charging.attempts({ from: spec.start, to, limit: 1_000_000 });
    const { accuracy, truth } = checkAttempts(manifest, observed);
    expect(accuracy.mismatches).toEqual([]);
    expect(accuracy.matched).toBe(accuracy.expected);
    expect(accuracy.unexpected).toBe(0);
    const summary = summariseTruth(truth);
    for (const d of ['Vehicle', 'Charger', 'Power', 'Service'] as const)
      expect(summary.byDomain[d].decidable).toBeGreaterThan(0);
    expect(summary.unknownFloor).toBeGreaterThan(0);
    expect(summary.unknownFloor).toBeLessThan(0.1);
    // Each entry carries its charger's real protocol version, which decides some expected answers.
    const versions = new Map(planFleet(spec).map((p) => [p.chargerId, p.version]));
    expect(manifest.every((m) => m.version === versions.get(m.chargerId))).toBe(true);
    expect(new Set(manifest.map((m) => m.version))).toEqual(new Set(['1.6', '2.0.1']));
    // Who failed: every failed attempt gets the answer a correct attribution must give, so the
    // design doc's targets hold with the twins' Unknown floor as the only Unknowns.
    const failures = await pipeline.queries.diagnosis.failures({ from: spec.start, to, limit: 1_000_000 });
    const grade = gradeAttribution(truth, failures);
    expect(grade.misses).toEqual([]);
    expect(grade.rightAnswer).toBe(grade.failed);
    expect(grade.extra).toBe(0);
    expect(grade.unknownShare).toBe(summary.unknownFloor);
    expect(failures.every((f) => f.revision === 1)).toBe(true);
    // NEVI: the exclusions are exactly the outages a power or vehicle fault began while a driver was
    // there to see it. Connector, firmware and service faults stay counted.
    const nevi = await pipeline.queries.nevi.uptime({
      fromDay: spec.start.slice(0, 10),
      toDay: to.slice(0, 10),
    });
    if (!nevi.ok) throw new Error('the NEVI report refused the range');
    const ng = gradeNevi(
      manifest,
      await pipeline.queries.health.outages({ from: spec.start, to }),
      nevi.value.exclusions,
    );
    expect(ng.exclusions).toBeGreaterThan(0);
    expect(ng.wrong).toBe(0);
    expect(ng.evidencableExcluded).toBe(ng.evidencable);
    expect(nevi.value.counted.NotPowerOrVehicle).toBeGreaterThan(0);
    // The manifest is the same on a re-run: same seed, same intents.
    expect((await playOffline(spec)).manifest).toEqual(manifest);
  }, 180_000);

  it('gives the same answers when every attempt arrives after every charger event (a consumer catching up)', async () => {
    // A fresh diagnostics consumer reads charger-events.v1 while charging-sessions and charger-health
    // are still working through the same events, so attempts and verdicts can arrive days of charger
    // time behind. Ten days is longer than the hard cap once was (7 days), which answered
    // EvidenceExpired here.
    const spec = { ...MIXED_FAULTS, chargers: 4, days: 10 };
    const { pipeline } = await playOffline(spec);
    const contracts = createContractValidator();
    const store = new InMemoryDiagnosisStore();
    const apply = diagnose({ uow: store, policy: ATTRIBUTION_POLICY_V2 });
    const evidence = createDiagnosisChargerEventsHandler({ apply, contracts });
    const attempts = createDiagnosisAttemptsHandler({ apply, contracts });
    const signals = createDiagnosisSignalsHandler({ apply, contracts });
    const events = pipeline.stores.ingestion.outbox;
    for (let i = 0; i < events.length; i += 500)
      await evidence(
        events
          .slice(i, i + 500)
          .map((e) => ({ key: e.chargerId, value: JSON.stringify(toChargerEventV1(e)) })),
      );
    const decided = pipeline.stores.sessions.outbox.filter((m) => m.topic === 'attempts.v1');
    for (let i = 0; i < decided.length; i += 500)
      await attempts(decided.slice(i, i + 500).map((m) => ({ key: m.key, value: JSON.stringify(m.value) })));
    const verdicts = pipeline.stores.power.outbox;
    for (let i = 0; i < verdicts.length; i += 500)
      await signals(verdicts.slice(i, i + 500).map((m) => ({ key: m.key, value: JSON.stringify(m.value) })));
    expect((await flushAll({ uow: store, policy: ATTRIBUTION_POLICY_V2 })()).ok).toBe(true);

    const window = {
      from: spec.start,
      to: new Date(Date.parse(spec.start) + 30 * 86_400_000).toISOString(),
      limit: 1e6,
    };
    const answer = (f: Awaited<ReturnType<typeof pipeline.queries.diagnosis.failures>>[number]) =>
      [f.attemptId, f.domain, f.unknownReason, f.confidence, f.mrecCode, f.rule, f.nextAction].join('|');
    const normal = (await pipeline.queries.diagnosis.failures(window)).map(answer).sort();
    const lagged = (await diagnosisQueries(store).failures(window)).map(answer).sort();
    expect(lagged).toEqual(normal);
    // The run has failures older than the old 7-day cap, so the test can tell the caps apart.
    const lastEvent = Math.max(...events.map((e) => e.occurredAt));
    const old = (await pipeline.queries.diagnosis.failures(window)).filter(
      (f) => Date.parse(f.startedAt) < lastEvent - 7 * 86_400_000,
    );
    expect(old.length).toBeGreaterThan(0);
  }, 180_000);
});
