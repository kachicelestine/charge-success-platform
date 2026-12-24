import * as fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import { attribute } from '../../src/domain/attribution-policy.ts';
import type { EvidenceFact } from '../../src/domain/fact.ts';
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

describe('attribution/v1: precedence (errors are not symmetric)', () => {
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

describe('attribution/v1: properties over any evidence', () => {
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
    fc
      .constantFrom('SuspendedEV', 'SuspendedEVSE', null)
      .map((s) => () => chargingState(45 * SEC, 'tx-1', s)),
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
