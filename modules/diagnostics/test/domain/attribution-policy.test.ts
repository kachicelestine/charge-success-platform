import * as fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import { attribute } from '../../src/domain/attribution-policy.ts';
import type { EvidenceFact } from '../../src/domain/fact.ts';
import type { SessionSupply, SupplyVerdict } from '../../src/domain/supply.ts';
import {
  attempt,
  booted,
  chargingState,
  command,
  ended,
  fault,
  resetSeq,
  SEC,
  started,
  status,
  supplyOf,
} from '../support.ts';

beforeEach(() => resetSeq());

const answer = (reason: string, facts: EvidenceFact[]) => {
  const a = attribute(attempt(reason), facts);
  return [a.domain, a.rule, a.mrec.code ?? a.mrec.unmappedReason, a.nextAction, a.unknownReason];
};

describe('attribution/v1: direct evidence names one side', () => {
  it.each([
    [
      'AuthorizationRejected',
      () => [],
      ['Service', 'service.authorization-refused', 'NoCodeForCause', 'CheckAuthorization', null],
    ],
    [
      'RemoteStartRejected',
      () => [],
      ['Service', 'service.authorization-refused', 'NoCodeForCause', 'CheckAuthorization', null],
    ],
    [
      'AuthorizationTimeout',
      () => [],
      ['Service', 'service.authorization-unanswered', 'NoCodeForCause', 'CheckAuthorization', null],
    ],
    [
      'AuthorizationError',
      () => [],
      ['Service', 'service.authorization-unanswered', 'NoCodeForCause', 'CheckAuthorization', null],
    ],
    [
      'StationRebooted',
      () => [started(10 * SEC, 1), booted(60 * SEC, null), ended(61 * SEC, 'tx-1', 'PowerLoss')],
      ['Power', 'power.stop-reason', 'CX015', 'CheckSiteSupply', null],
    ],
    [
      'ConnectorFaulted',
      () => [status(30 * SEC, 1, 'Faulted', { errorCode: 'UnderVoltage', vendorErrorCode: 'CX006' })],
      ['Power', 'power.fault-code', 'CX006', 'CheckSiteSupply', null],
    ],
    [
      'ConnectorFaulted',
      () => [fault(30 * SEC, 1, 'OverVoltage')],
      ['Power', 'power.fault-code', 'CX005', 'CheckSiteSupply', null],
    ],
    [
      'StoppedBeforeThreshold',
      () => [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'PowerQuality')],
      ['Power', 'power.stop-reason', 'NoCodeForCause', 'CheckSiteSupply', null],
    ],
    [
      'StationRebooted',
      () => [command(20 * SEC, 'Reset'), booted(60 * SEC, null)],
      ['Service', 'service.operator-command', 'NoCodeForCause', 'ReviewOperatorCommand', null],
    ],
    [
      'StationRebooted',
      () => [booted(60 * SEC, 'RemoteReset')],
      ['Service', 'service.operator-command', 'NoCodeForCause', 'ReviewOperatorCommand', null],
    ],
    [
      'StoppedBeforeThreshold',
      () => [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'SoftReset')],
      ['Service', 'service.operator-command', 'NoCodeForCause', 'ReviewOperatorCommand', null],
    ],
    [
      'ConnectorFaulted',
      () => [status(30 * SEC, 1, 'Faulted', { errorCode: 'ConnectorLockFailure', vendorErrorCode: 'CX001' })],
      ['Charger', 'charger.fault-code', 'CX001', 'RemoteResetThenTechnician', null],
    ],
    [
      'ConnectorFaulted',
      () => [fault(30 * SEC, 1, 'HighTemperature', 'CX003')],
      ['Charger', 'charger.fault-code', 'CX003', 'RemoteResetThenTechnician', null],
    ],
    [
      'ConnectorFaulted',
      () => [status(30 * SEC, 1, 'Faulted', { errorCode: 'PowerSwitchFailure' })],
      ['Charger', 'charger.fault-code', 'CodeNotInMrec', 'RemoteResetThenTechnician', null],
    ],
    [
      'StationRebooted',
      () => [started(10 * SEC, 1), booted(60 * SEC, 'Watchdog'), ended(61 * SEC, 'tx-1', 'Reboot')],
      ['Charger', 'charger.restart', 'NoCodeForCause', 'WatchForRepeats', null],
    ],
    [
      'StationRebooted',
      () => [started(10 * SEC, 1), booted(60 * SEC, null), ended(61 * SEC, 'tx-1', 'Reboot')],
      ['Charger', 'charger.restart', 'NoCodeForCause', 'WatchForRepeats', null],
    ],
    [
      'NoEnergyDelivered',
      () => [started(10 * SEC, 1), chargingState(20 * SEC, 'tx-1', 'SuspendedEVSE')],
      ['Charger', 'charger.suspended-evse', 'NoFaultReported', 'RemoteReset', null],
    ],
    [
      'StoppedBeforeThreshold',
      () => [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'StoppedByEV')],
      ['Vehicle', 'vehicle.stopped-by-ev', 'NoCodeForCause', 'NoChargerAction', null],
    ],
    [
      'StoppedBeforeThreshold',
      () => [
        status(30 * SEC, 1, 'Occupied', { suspension: 'SuspendedEV' }),
        started(10 * SEC, 1),
        ended(60 * SEC, 'tx-1', 'EVDisconnected'),
      ],
      ['Vehicle', 'vehicle.suspended-ev', 'NoCodeForCause', 'NoChargerAction', null],
    ],
  ] as const)('%s with this evidence → %j', (reason, facts, expected) => {
    expect(answer(reason, facts() as EvidenceFact[])).toEqual(expected);
  });
});

describe('attribution/v1: Unknown, with the reason, when nothing names one side', () => {
  it.each([
    ['NoTransaction', 'NoTransactionNoCause'],
    ['StoppedBeforeThreshold', 'EitherSideCanStop'],
    ['NoEnergyDelivered', 'NoSuspensionDetail'],
    ['ConnectorFaulted', 'FaultWithoutCode'],
    ['StationRebooted', 'RebootWithoutReason'],
    ['DecisionWindowExpired', 'DecisionWindowExpired'],
    ['SomethingNew', 'NoRuleMatched'],
  ])('%s alone → Unknown (%s)', (reason, unknownReason) => {
    const a = attribute(attempt(reason), []);
    expect([a.domain, a.unknownReason, a.confidence, a.nextAction]).toEqual([
      'Unknown',
      unknownReason,
      'none',
      'WatchForRepeats',
    ]);
  });

  it('an unplug or a local stop after a minute, with no fault and no suspension, is either side', () => {
    const facts = [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'EVDisconnected')];
    expect(answer('StoppedBeforeThreshold', facts)).toEqual([
      'Unknown',
      'unknown.no-cause',
      'NoFaultReported',
      'WatchForRepeats',
      'EitherSideCanStop',
    ]);
  });

  it("a code it doesn't know, or one that blames no single side, is Unknown: never guessed", () => {
    expect(
      answer('ConnectorFaulted', [
        status(30 * SEC, 1, 'Faulted', { errorCode: 'OtherError', vendorErrorCode: 'VX-17' }),
      ]),
    ).toEqual(['Unknown', 'unknown.fault-code', 'CodeNotInMrec', 'WatchForRepeats', 'UnrecognisedFaultCode']);
    expect(
      answer('ConnectorFaulted', [status(30 * SEC, 1, 'Faulted', { errorCode: 'GroundFailure' })]),
    ).toEqual(['Unknown', 'unknown.fault-code', 'CX002', 'WatchForRepeats', 'FaultCodeEitherSide']);
    // CX009 is a driver who didn't authorise in time after plugging in: nobody's fault domain.
    expect(answer('NoTransaction', [fault(30 * SEC, 1, 'Problem', 'CX009')])[4]).toBe('FaultCodeEitherSide');
  });

  it('the charger saying both that the car and that it held energy back is a conflict', () => {
    const facts = [
      started(10 * SEC, 1),
      chargingState(20 * SEC, 'tx-1', 'SuspendedEVSE'),
      chargingState(30 * SEC, 'tx-1', 'SuspendedEV'),
    ];
    expect(answer('NoEnergyDelivered', facts)[4]).toBe('ConflictingEvidence');
    // A restart said to be a reboot, after a power-up boot, contradicts itself too.
    resetSeq();
    expect(
      answer('StationRebooted', [
        started(10 * SEC, 1),
        booted(60 * SEC, 'PowerUp'),
        ended(61 * SEC, 'tx-1', 'Reboot'),
      ])[4],
    ).toBe('ConflictingEvidence');
  });

  it('evidence pruned before the attempt arrived is Unknown, unless the attempt itself decides', () => {
    expect(attribute(attempt('ConnectorFaulted'), [], { evidenceExpired: true }).unknownReason).toBe(
      'EvidenceExpired',
    );
    expect(attribute(attempt('AuthorizationTimeout'), [], { evidenceExpired: true }).domain).toBe('Service');
  });
});

describe('attribution/v1: what each Unknown names, rule and evidence included', () => {
  it('names only the facts that suggest its reason, out of everything in the window', () => {
    const occupied = status(10 * SEC, 1, 'Occupied');
    const start = started(15 * SEC, 1);
    const faulted = status(20 * SEC, 1, 'Faulted');
    const boot = booted(40 * SEC, null);
    const stop = ended(50 * SEC, 'tx-1', 'Local');
    const facts = [occupied, start, faulted, boot, stop];
    const named = (reason: string) => {
      const a = attribute(attempt(reason), facts);
      return [a.rule, a.unknownReason, a.used];
    };
    expect(named('ConnectorFaulted')).toEqual(['unknown.no-cause', 'FaultWithoutCode', [faulted.seq]]);
    expect(named('StationRebooted')).toEqual(['unknown.no-cause', 'RebootWithoutReason', [boot.seq]]);
    expect(named('StoppedBeforeThreshold')).toEqual(['unknown.no-cause', 'EitherSideCanStop', [stop.seq]]);
    expect(named('NoEnergyDelivered')).toEqual(['unknown.no-cause', 'NoSuspensionDetail', [stop.seq]]);
    expect(named('NoTransaction')).toEqual(['unknown.no-cause', 'NoTransactionNoCause', []]);
    expect(named('DecisionWindowExpired')).toEqual(['unknown.no-cause', 'DecisionWindowExpired', []]);
    expect(named('SomethingNew')).toEqual(['unknown.no-cause', 'NoRuleMatched', []]);
  });

  it('a conflict names both sides; expired evidence names nothing', () => {
    const start = started(10 * SEC, 1);
    const byCharger = chargingState(20 * SEC, 'tx-1', 'SuspendedEVSE');
    const byCar = chargingState(30 * SEC, 'tx-1', 'SuspendedEV');
    const suspended = attribute(attempt('NoEnergyDelivered'), [start, byCharger, byCar]);
    expect([suspended.rule, suspended.used]).toEqual([
      'unknown.conflicting-evidence',
      [byCharger.seq, byCar.seq],
    ]);
    const powerUp = booted(60 * SEC, 'PowerUp');
    const reboot = ended(61 * SEC, 'tx-1', 'Reboot');
    const restarted = attribute(attempt('StationRebooted'), [start, powerUp, reboot]);
    expect([restarted.rule, restarted.used]).toEqual([
      'unknown.conflicting-evidence',
      [powerUp.seq, reboot.seq],
    ]);
    const expired = attribute(attempt('ConnectorFaulted'), [start, byCharger], { evidenceExpired: true });
    expect([expired.rule, expired.used]).toEqual(['unknown.evidence-expired', []]);
  });
});

describe('attribution/v1: precedence (errors are not symmetric)', () => {
  it.each(['RemoteReset', 'ScheduledReset', 'FirmwareUpdate'])(
    "a restart someone scheduled or commanded (%s) is the operator's",
    (reason) => {
      expect(answer('StationRebooted', [booted(30 * SEC, reason)]).slice(0, 2)).toEqual([
        'Service',
        'service.operator-command',
      ]);
    },
  );

  it("an availability change the operator commanded is the operator's", () => {
    expect(answer('ConnectorFaulted', [command(10 * SEC, 'ChangeAvailability', 1)]).slice(0, 2)).toEqual([
      'Service',
      'service.operator-command',
    ]);
  });

  it("with no OCPP fault, a vendor's own code or one that only looks like MREC is no fault", () => {
    for (const vendorErrorCode of ['E-42', 'XCX015', 'CX0150', 'CX15'])
      expect(
        answer('ConnectorFaulted', [
          status(20 * SEC, 1, 'Faulted', { errorCode: 'NoError', vendorErrorCode }),
        ])[4],
      ).toBe('FaultWithoutCode');
  });

  it('power outranks a charger fault: a sag makes the charger fault too', () => {
    const facts = [
      status(20 * SEC, 1, 'Faulted', { errorCode: 'HighTemperature', vendorErrorCode: 'CX003' }),
      fault(25 * SEC, 1, 'UnderVoltage', 'CX006'),
    ];
    expect(answer('ConnectorFaulted', facts)[0]).toBe('Power');
  });

  it("an operator's reset outranks a restart: not a broken charger", () => {
    const facts = [command(10 * SEC, 'Reset'), started(5 * SEC, 1), ended(61 * SEC, 'tx-1', 'Reboot')];
    expect(answer('StationRebooted', facts)[0]).toBe('Service');
  });

  it('a charger fault outranks the car stopping: the car reacts to the fault', () => {
    const facts = [
      status(20 * SEC, 1, 'Faulted', { errorCode: 'ConnectorLockFailure' }),
      status(25 * SEC, 1, 'Occupied', { suspension: 'SuspendedEV' }),
    ];
    expect(answer('ConnectorFaulted', facts)[0]).toBe('Charger');
  });

  it('an MREC code in the vendor or tech code wins over the OCPP code', () => {
    expect(
      answer('ConnectorFaulted', [
        status(20 * SEC, 1, 'Faulted', { errorCode: 'OtherError', vendorErrorCode: 'CX003' }),
      ]),
    ).toEqual(['Charger', 'charger.fault-code', 'CX003', 'RemoteResetThenTechnician', null]);
    // An MREC code with NoError still counts: ChargeX carries codes in vendorErrorCode for 1.6.
    expect(
      answer('ConnectorFaulted', [status(20 * SEC, 1, 'Faulted', { vendorErrorCode: 'CX015' })])[0],
    ).toBe('Power');
  });

  it.each(['HardReset', 'SoftReset', 'ImmediateReset'])(
    "a transaction stopped by a commanded %s is the operator's",
    (reason) => {
      expect(
        answer('StoppedBeforeThreshold', [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', reason)]).slice(0, 2),
      ).toEqual(['Service', 'service.operator-command']);
    },
  );

  it('with several charger faults, the first the charger reported names the code, whatever the order held', () => {
    const lock = status(20 * SEC, 1, 'Faulted', {
      errorCode: 'ConnectorLockFailure',
      vendorErrorCode: 'CX001',
    });
    const heat = fault(30 * SEC, 1, 'HighTemperature', 'CX003');
    expect(answer('ConnectorFaulted', [lock, heat])[2]).toBe('CX001');
    expect(answer('ConnectorFaulted', [heat, lock])[2]).toBe('CX001');
  });

  it('the first fault names the code even when it has none: a later fault with a code is a symptom', () => {
    const internal = fault(20 * SEC, 1, 'InternalError');
    const lock = fault(30 * SEC, 1, 'ConnectorLockFailure', 'CX001');
    expect(answer('ConnectorFaulted', [lock, internal]).slice(0, 3)).toEqual([
      'Charger',
      'charger.fault-code',
      'CodeNotInMrec',
    ]);
    const lostComms = fault(20 * SEC, 1, 'EVCommunicationError');
    const ground = fault(30 * SEC, 1, 'GroundFailure');
    expect(answer('NoTransaction', [ground, lostComms])[2]).toBe('CodeNotInMrec');
  });

  it('a fault code named like an inherited property is unrecognised, not a match', () => {
    expect(answer('NoTransaction', [fault(30 * SEC, 1, 'toString')])[4]).toBe('UnrecognisedFaultCode');
    expect(answer('NoTransaction', [fault(30 * SEC, 1, 'constructor')])[4]).toBe('UnrecognisedFaultCode');
  });

  it('a remote stop, an unlock or an unaccepted command is no operator fault', () => {
    expect(
      answer('StoppedBeforeThreshold', [
        command(20 * SEC, 'RemoteStop'),
        command(30 * SEC, 'UnlockConnector'),
      ])[0],
    ).toBe('Unknown');
  });
});

/** Any evidence a window might hold, and any failure reason: for the properties below. */
const factArb: fc.Arbitrary<() => EvidenceFact> = fc.oneof(
  fc.constantFrom('Faulted', 'Available', 'Occupied').chain((av) =>
    fc
      .record({
        errorCode: fc.constantFrom(
          null,
          'ConnectorLockFailure',
          'UnderVoltage',
          'GroundFailure',
          'OtherError',
          'HighTemperature',
        ),
        vendorErrorCode: fc.constantFrom(null, 'CX001', 'CX006', 'CX015', 'CX099', 'V-1'),
        suspension: fc.constantFrom(null, 'SuspendedEV', 'SuspendedEVSE'),
      })
      .map((x) => () => status(30 * SEC, 1, av as 'Faulted', x as never)),
  ),
  fc.constantFrom(null, 'PowerUp', 'Watchdog', 'RemoteReset').map((r) => () => booted(40 * SEC, r)),
  fc
    .constantFrom(
      null,
      'PowerLoss',
      'Reboot',
      'StoppedByEV',
      'EVDisconnected',
      'Local',
      'PowerQuality',
      'HardReset',
    )
    .map((r) => () => ended(50 * SEC, 'tx-1', r)),
  fc.constantFrom('SuspendedEV', 'SuspendedEVSE', null).map((s) => () => chargingState(45 * SEC, 'tx-1', s)),
  fc
    .constantFrom('Reset', 'RemoteStop', 'ChangeAvailability')
    .map((c) => () => command(35 * SEC, c as 'Reset')),
);
const reasonArb = fc.constantFrom(
  'AuthorizationRejected',
  'AuthorizationTimeout',
  'NoTransaction',
  'ConnectorFaulted',
  'StoppedBeforeThreshold',
  'NoEnergyDelivered',
  'StationRebooted',
  'DecisionWindowExpired',
);

describe('attribution/v1: properties over any evidence', () => {
  it('one domain, or Unknown exactly with a reason; a code or a reason for none; only facts it was given', async () => {
    await fc.assert(
      fc.property(reasonArb, fc.array(factArb, { maxLength: 8 }), (reason, makers) => {
        resetSeq();
        const facts = makers.map((m) => m());
        const a = attribute(attempt(reason), facts);
        expect(a.domain === 'Unknown').toBe(a.unknownReason !== null);
        expect(a.domain === 'Unknown').toBe(a.confidence === 'none');
        expect((a.mrec.code === null) !== (a.mrec.unmappedReason === null)).toBe(true);
        const seqs = new Set(facts.map((f) => f.seq));
        expect(a.used.every((s) => seqs.has(s))).toBe(true);
      }),
    );
  });

  it('the answer depends on the set of facts, never their order', async () => {
    await fc.assert(
      fc.property(reasonArb, fc.array(factArb, { maxLength: 8 }), fc.integer(), (reason, makers, seed) => {
        resetSeq();
        const facts = makers.map((m) => m());
        const shuffled = [...facts].sort(
          (x, y) => ((x.seq * 7919 + seed) % 13) - ((y.seq * 7919 + seed) % 13),
        );
        expect(attribute(attempt(reason), shuffled)).toEqual(attribute(attempt(reason), facts));
      }),
    );
  });
});

describe('attribution/v2: a supply exhausted by back-to-back sessions (power.supply-exhausted)', () => {
  /** A 2.0.1 session that delivered nothing: the charger held energy back until the driver gave up. */
  const heldBack = () => [
    started(10 * SEC, 1),
    chargingState(20 * SEC, 'tx-1', 'SuspendedEVSE'),
    ended(60 * SEC, 'tx-1', 'Local'),
  ];
  const endOf = (facts: EvidenceFact[]) => facts.find((f) => f.kind === 'TransactionEnded') as EvidenceFact;
  const v2 = (reason: string, facts: EvidenceFact[], verdict: SupplyVerdict | null, evidence?: number[]) => {
    const supplies = verdict === null ? [] : [supplyOf(endOf(facts), verdict, evidence)];
    return attribute(attempt(reason), facts, { supplies });
  };
  const brief = (a: ReturnType<typeof attribute>) => [
    a.domain,
    a.rule,
    a.mrec.code ?? a.mrec.unmappedReason,
    a.nextAction,
    a.confidence,
  ];

  it("answers Power by pattern when nothing flowed and the charger held energy back: the site's evidence, not the charger's", () => {
    const facts = heldBack();
    // The verdict rests on the chain: earlier sessions' lowest readings and ends, then this one's.
    const a = v2('NoEnergyDelivered', facts, 'Exhausted', [101, 102, 140, 141, endOf(facts).seq]);
    expect(brief(a)).toEqual([
      'Power',
      'power.supply-exhausted',
      'NoCodeForCause',
      'CheckSiteSupply',
      'pattern',
    ]);
    expect(a.unknownReason).toBeNull();
    expect(a.used).toEqual([endOf(facts).seq, 101, 102, 140, 141].sort((x, y) => x - y));
  });

  it('answers Power when nothing said who held energy back (OCPP 1.6), where v1 answered Unknown', () => {
    const facts = [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'Local')];
    expect(brief(v2('NoEnergyDelivered', facts, 'Exhausted'))).toEqual([
      'Power',
      'power.supply-exhausted',
      'NoCodeForCause',
      'CheckSiteSupply',
      'pattern',
    ]);
    expect(v2('NoEnergyDelivered', facts, null).unknownReason).toBe('NoSuspensionDetail');
  });

  it.each(['Full', 'Limited', 'Depleting', 'Unknown'] as const)(
    "a supply judged %s leaves v1's answer: only an exhausted one is a pattern",
    (verdict) => {
      expect(brief(v2('NoEnergyDelivered', heldBack(), verdict))).toEqual(
        brief(v2('NoEnergyDelivered', heldBack(), null)),
      );
      expect(v2('NoEnergyDelivered', heldBack(), verdict).rule).toBe('charger.suspended-evse');
    },
  );

  it("never when the car's side explains it: the car held back, stopped, or both sides did", () => {
    const evHeld = [
      started(10 * SEC, 1),
      chargingState(20 * SEC, 'tx-1', 'SuspendedEV'),
      ended(60 * SEC, 'tx-1', 'Local'),
    ];
    expect(v2('NoEnergyDelivered', evHeld, 'Exhausted').rule).toBe('vehicle.suspended-ev');
    resetSeq();
    const evStopped = [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'StoppedByEV')];
    expect(v2('NoEnergyDelivered', evStopped, 'Exhausted').rule).toBe('vehicle.stopped-by-ev');
    resetSeq();
    const both = [
      ...heldBack().slice(0, 2),
      chargingState(30 * SEC, 'tx-1', 'SuspendedEV'),
      ended(60 * SEC, 'tx-1', 'Local'),
    ];
    expect(v2('NoEnergyDelivered', both, 'Exhausted').unknownReason).toBe('ConflictingEvidence');
  });

  it('only when nothing flowed: a session that stopped early is still either side', () => {
    const facts = [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'EVDisconnected')];
    expect(v2('StoppedBeforeThreshold', facts, 'Exhausted').unknownReason).toBe('EitherSideCanStop');
  });

  it('direct evidence outranks the pattern: a power stop reason, a charger fault code, a restart', () => {
    const cut = [started(10 * SEC, 1), ended(60 * SEC, 'tx-1', 'PowerLoss')];
    expect(v2('NoEnergyDelivered', cut, 'Exhausted').rule).toBe('power.stop-reason');
    resetSeq();
    const hot = [
      started(10 * SEC, 1),
      status(30 * SEC, 1, 'Faulted', { errorCode: 'HighTemperature' }),
      ended(60 * SEC, 'tx-1', 'Local'),
    ];
    expect(v2('NoEnergyDelivered', hot, 'Exhausted').rule).toBe('charger.fault-code');
    resetSeq();
    const crash = [started(10 * SEC, 1), booted(50 * SEC, 'Watchdog'), ended(60 * SEC, 'tx-1', 'Reboot')];
    expect(v2('NoEnergyDelivered', crash, 'Exhausted').rule).toBe('charger.restart');
  });

  it('an authorization failure or expired evidence is decided before any verdict is read', () => {
    expect(v2('AuthorizationRejected', heldBack(), 'Exhausted').rule).toBe('service.authorization-refused');
    const a = attribute(attempt('NoEnergyDelivered'), heldBack(), {
      evidenceExpired: true,
      supplies: [supplyOf(endOf(heldBack()), 'Exhausted')],
    });
    expect(a.rule).toBe('unknown.evidence-expired');
  });

  it('differs from v1 only where the pattern decides, and uses only the facts and verdicts it was given', async () => {
    const verdictArb = fc.constantFrom<SupplyVerdict>('Full', 'Limited', 'Depleting', 'Exhausted', 'Unknown');
    await fc.assert(
      fc.property(reasonArb, fc.array(factArb, { maxLength: 8 }), verdictArb, (reason, makers, verdict) => {
        resetSeq();
        const facts = makers.map((m) => m());
        const supplies: SessionSupply[] = facts
          .filter((f) => f.kind === 'TransactionEnded')
          .map((f) => supplyOf(f, verdict, [f.seq, 900, 901]));
        const withVerdicts = attribute(attempt(reason), facts, { supplies });
        const without = attribute(attempt(reason), facts);
        if (withVerdicts.rule === 'power.supply-exhausted') {
          expect(withVerdicts).toMatchObject({ domain: 'Power', confidence: 'pattern' });
          expect(reason).toBe('NoEnergyDelivered');
          expect(verdict).toBe('Exhausted');
        } else expect(withVerdicts).toEqual(without);
        const seqs = new Set([...facts.map((f) => f.seq), ...supplies.flatMap((x) => x.evidence)]);
        expect(withVerdicts.used.every((x) => seqs.has(x))).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});
