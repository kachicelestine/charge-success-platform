import {
  type AttemptEventV1,
  type ChargerEventV1,
  createContractValidator,
  type SignalEventV1,
  TOPIC_RETENTION_MS,
} from '@csp/event-contracts';
import { ok } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  createDiagnosisAttemptsHandler,
  createDiagnosisChargerEventsHandler,
  createDiagnosisSignalsHandler,
} from '../../src/adapters/inbound/batch-handlers.ts';
import { toFact, toFailedAttempt, toSupply } from '../../src/adapters/inbound/fact-mapper.ts';
import type { Diagnose } from '../../src/application/commands/diagnose.ts';
import { ATTRIBUTION_POLICY_V1, ATTRIBUTION_POLICY_V2 } from '../../src/domain/attribution-policy.ts';

const at = '2026-03-02T08:00:00.000Z';
const envelope = {
  id: 'CP-1:5',
  chargerId: 'CP-1',
  seq: 5,
  occurredAt: at,
  receivedAt: at,
  ocppVersion: '2.0.1',
  offline: false,
  source: { connectionId: 'c1', frameSeq: 9, messageId: 'm1', action: 'NotifyEvent' },
} as const;
const ev = <T extends ChargerEventV1['type']>(type: T, data: Extract<ChargerEventV1, { type: T }>['data']) =>
  ({ ...envelope, type, data }) as ChargerEventV1;
const problem = (over: { variable?: string; techCode?: string | null; cleared?: boolean } = {}) =>
  ev('DeviceEventReported', {
    evseId: 1,
    component: 'Connector',
    variable: over.variable ?? 'Problem',
    actualValue: 'UnderVoltage',
    techCode: over.techCode === undefined ? 'CX006' : over.techCode,
    cleared: over.cleared ?? false,
  });

describe("toFact: charger-events.v1 in diagnostics' own words", () => {
  it('maps the evidence it needs and lets everything else only move time', () => {
    expect(
      toFact(
        ev('ConnectorStatusReported', {
          evseId: 1,
          connectorId: 1,
          availability: 'Occupied',
          phase: 'SuspendedEV',
          errorCode: 'NoError',
          vendorErrorCode: null,
          info: null,
        }),
      ),
    ).toMatchObject({ kind: 'StatusReported', suspension: 'SuspendedEV', errorCode: null, seq: 5 });
    expect(toFact(problem())).toMatchObject({ kind: 'FaultRaised', code: 'UnderVoltage', techCode: 'CX006' });
    // A problem that cleared, or a plain monitoring value, is not a fault.
    expect(toFact(problem({ cleared: true }))).toMatchObject({ kind: 'TimeAdvanced' });
    expect(toFact(problem({ variable: 'Temperature', techCode: null }))).toMatchObject({
      kind: 'TimeAdvanced',
    });
    expect(toFact(problem({ variable: 'Temperature' }))).toMatchObject({ kind: 'FaultRaised' });
    // A problem without a tech code is still a fault: the policy reads its OCPP value.
    expect(toFact(problem({ techCode: null }))).toMatchObject({ kind: 'FaultRaised', techCode: null });
    expect(
      toFact(ev('ChargerBooted', { vendor: 'V', model: 'M', firmwareVersion: null, reason: 'Watchdog' })),
    ).toMatchObject({ kind: 'Booted', reason: 'Watchdog' });
    expect(
      toFact(ev('ChargingStateChanged', { transactionRef: 't', evseId: null, state: 'Charging' })),
    ).toMatchObject({ kind: 'ChargingStateChanged', suspension: null });
    expect(
      toFact(
        ev('TransactionEnded', {
          transactionRef: 't',
          evseId: null,
          meterStopWh: 5,
          stopReason: 'PowerLoss',
        }),
      ),
    ).toMatchObject({ kind: 'TransactionEnded', stopReason: 'PowerLoss' });
    expect(
      toFact(
        ev('RemoteCommandIssued', { command: 'Reset', evseId: null, accepted: false, status: 'Rejected' }),
      ),
    ).toMatchObject({ kind: 'TimeAdvanced' });
    expect(
      toFact(
        ev('RemoteCommandIssued', { command: 'Reset', evseId: null, accepted: true, status: 'Accepted' }),
      ),
    ).toMatchObject({ kind: 'OperatorCommand', command: 'Reset' });
    expect(toFact(ev('HeartbeatObserved', {}))).toMatchObject({ kind: 'TimeAdvanced', seq: 5 });
    expect(toFact({ ...ev('HeartbeatObserved', {}), occurredAt: 'yesterday' })).toBeNull();
  });
});

const attemptEvent = (
  type: AttemptEventV1['type'],
  over: Partial<AttemptEventV1['attempt']> = {},
): AttemptEventV1 => ({
  id: 'CP-1:out:3',
  chargerId: 'CP-1',
  seq: 3,
  occurredAt: at,
  type,
  attempt: {
    attemptId: 'CP-1#a1',
    chargerId: 'CP-1',
    evseId: 1,
    connectorId: 1,
    startedAt: at,
    trigger: 'PlugIn',
    first: true,
    policyVersion: 'success-policy/v1',
    tokenHash: null,
    sessionId: null,
    status: type === 'AttemptFailed' ? 'Failed' : 'Open',
    decidedAt: type === 'AttemptFailed' ? at : null,
    failureReason: type === 'AttemptFailed' ? 'NoTransaction' : null,
    energyWh: 0,
    chargingDurationMs: 0,
    evidence: { chargerEventSeqs: [4, 2, 4] },
    ...over,
  },
});

describe('toFailedAttempt: attempts.v1', () => {
  it('a failure becomes a case to diagnose; any other event only says how far attempts have come', () => {
    expect(toFailedAttempt(attemptEvent('AttemptFailed'))).toMatchObject({
      kind: 'Attempt',
      seq: 3,
      failed: { attemptId: 'CP-1#a1', failureReason: 'NoTransaction', evidence: [2, 4] },
    });
    expect(toFailedAttempt(attemptEvent('AttemptStarted'))).toMatchObject({ kind: 'Attempt', failed: null });
  });

  it('a decision dated before its start (a charger clock that stepped back) is taken at the start, not dropped', () => {
    const r = toFailedAttempt(
      attemptEvent('AttemptFailed', { startedAt: at, decidedAt: '2026-03-02T07:59:00.000Z' }),
    );
    expect(r).toMatchObject({ kind: 'Attempt', failed: { attemptId: 'CP-1#a1' } });
    if (r.kind !== 'Attempt' || r.failed === null) throw new Error('expected a failed attempt');
    expect(r.failed.decidedAt).toBe(r.failed.startedAt);
  });

  it('refuses a failure with no evidence or no reason: its case could not be proved', () => {
    expect(toFailedAttempt(attemptEvent('AttemptFailed', { evidence: { chargerEventSeqs: [] } }))).toEqual({
      kind: 'Invalid',
      reason: 'NoEvidence',
    });
    expect(toFailedAttempt(attemptEvent('AttemptFailed', { failureReason: null }))).toMatchObject({
      kind: 'Invalid',
    });
  });
});

const signal = (over: Partial<SignalEventV1['session']> = {}, seq = 3): SignalEventV1 => ({
  id: `CP-1:power:${seq}`,
  chargerId: 'CP-1',
  seq,
  occurredAt: '2026-03-02T08:01:00.000Z',
  type: 'SessionPowerSummarised',
  session: {
    transactionRef: 'tx-1',
    evseId: 1,
    startedAt: at,
    endedAt: '2026-03-02T08:01:00.000Z',
    supply: 'Exhausted',
    lowestOfferedW: 0,
    meanOfferedW: 0,
    meanDrawnW: 0,
    referenceW: 50_000,
    chain: 4,
    evidence: { chargerEventSeqs: [41, 12, 30, 12] },
    sourceSeq: 41,
    policyVersion: 'power/v1',
    ...over,
  },
});

describe('toSupply: signals.v1', () => {
  it("a session summary becomes the verdict on its transaction end, matched by that end's seq", () => {
    expect(toSupply(signal())).toEqual({
      kind: 'Supply',
      seq: 3,
      supply: {
        sourceSeq: 41,
        endedAt: Date.parse('2026-03-02T08:01:00.000Z'),
        verdict: 'Exhausted',
        evidence: [12, 30, 41],
      },
    });
  });

  it("a verdict this context doesn't know reads as Unknown, which no rule acts on", () => {
    const later = signal({ supply: 'Brownout' as SignalEventV1['session']['supply'] });
    expect(toSupply(later)).toMatchObject({ supply: { verdict: 'Unknown' } });
  });

  it('a summary whose end time cannot be read is refused, not guessed', () => {
    expect(toSupply(signal({ endedAt: 'yesterday' }))).toEqual({
      kind: 'Invalid',
      reason: 'UnparseableTime',
    });
  });
});

describe('the batch handlers', () => {
  const contracts = createContractValidator();
  const capture = () => {
    const calls: Diagnose[] = [];
    const apply = async (cmd: Diagnose) => {
      calls.push(cmd);
      return ok({ emitted: 0 });
    };
    return { calls, apply };
  };

  it('validate against the contract, count what they reject, and apply once per station in order', async () => {
    const { calls, apply } = capture();
    const invalid: string[] = [];
    const handle = createDiagnosisChargerEventsHandler({
      apply,
      contracts,
      onInvalid: (r) => invalid.push(r),
    });
    const second = { ...ev('HeartbeatObserved', {}), seq: 6, id: 'CP-1:6' };
    const other = { ...ev('HeartbeatObserved', {}), chargerId: 'CP-2', id: 'CP-2:1', seq: 1 };
    const r = await handle([
      { key: 'CP-1', value: JSON.stringify(ev('HeartbeatObserved', {})) },
      { key: 'CP-1', value: 'not json' },
      { key: 'CP-1', value: JSON.stringify({ ...second, seq: -1 }) },
      { key: 'CP-2', value: JSON.stringify(other) },
      { key: 'CP-1', value: JSON.stringify(second) },
    ]);
    expect(r).toEqual({ emitted: 0, invalid: 2, chargers: 2 });
    expect(invalid[0]).toBe('NotJson');
    expect(
      calls.map((c) => [c.chargerId, c.inputs.map((i) => (i.kind === 'Fact' ? i.fact.seq : null))]),
    ).toEqual([
      ['CP-1', [5, 6]],
      ['CP-2', [1]],
    ]);
  });

  it('signals: a summary that breaks the contract is counted; the rest reach their station in order', async () => {
    const { calls, apply } = capture();
    const invalid: string[] = [];
    const handle = createDiagnosisSignalsHandler({ apply, contracts, onInvalid: (r) => invalid.push(r) });
    const broken = { ...signal({}, 4), session: { ...signal().session, sourceSeq: -1 } };
    const r = await handle([
      { key: 'CP-1', value: JSON.stringify(signal()) },
      { key: 'CP-1', value: JSON.stringify(broken) },
      { key: 'CP-1', value: JSON.stringify(signal({ sourceSeq: 57, supply: 'Full' }, 5)) },
    ]);
    expect(r).toEqual({ emitted: 0, invalid: 1, chargers: 1 });
    expect(calls[0]?.inputs).toMatchObject([
      { kind: 'Supply', seq: 3, supply: { sourceSeq: 41, verdict: 'Exhausted' } },
      { kind: 'Supply', seq: 5, supply: { sourceSeq: 57, verdict: 'Full' } },
    ]);
  });

  it('signals: a verdict added to the contract later reaches diagnostics as Unknown, not as invalid', async () => {
    const { calls, apply } = capture();
    const invalid: string[] = [];
    const handle = createDiagnosisSignalsHandler({ apply, contracts, onInvalid: (r) => invalid.push(r) });
    const later = signal({ supply: 'Brownout' as SignalEventV1['session']['supply'] });
    const r = await handle([
      { key: 'CP-1', value: JSON.stringify(later) },
      // Structure is still checked: a verdict that isn't a string is refused.
      { key: 'CP-1', value: JSON.stringify(signal({ supply: 7 as never }, 4)) },
    ]);
    expect(r).toEqual({ emitted: 0, invalid: 1, chargers: 1 });
    expect(invalid).toHaveLength(1);
    expect(calls[0]?.inputs).toMatchObject([
      { kind: 'Supply', seq: 3, supply: { sourceSeq: 41, verdict: 'Unknown' } },
    ]);
  });

  it('attempts: an unprovable failure is counted, not applied', async () => {
    const { calls, apply } = capture();
    const handle = createDiagnosisAttemptsHandler({ apply, contracts });
    const r = await handle([
      { key: 'CP-1', value: JSON.stringify(attemptEvent('AttemptStarted')) },
      {
        key: 'CP-1',
        value: JSON.stringify(attemptEvent('AttemptFailed', { evidence: { chargerEventSeqs: [] } })),
      },
    ]);
    expect(r.invalid).toBe(1);
    expect(calls[0]?.inputs).toMatchObject([{ kind: 'Attempt', failed: null }]);
  });
});

describe('retention against the input topics', () => {
  it('keeps evidence as long as Kafka keeps every input, so a consumer catching up still finds it', () => {
    for (const p of [ATTRIBUTION_POLICY_V1, ATTRIBUTION_POLICY_V2])
      for (const topic of ['charger-events.v1', 'attempts.v1', 'signals.v1'] as const)
        expect(p.maxRetentionMs).toBeGreaterThanOrEqual(TOPIC_RETENTION_MS[topic]);
  });
});
