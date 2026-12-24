import { describe, expect, it } from 'vitest';
import {
  type AttemptEventV1,
  type ChargerEventV1,
  compareSchemas,
  createContractValidator,
  type FailureEventV1,
  type JsonSchema,
  type OcppFrameRecordV1,
  type SessionEventV1,
  type SignalEventV1,
  type StatusObservationV1,
  TOPICS,
} from '../src/index.ts';

const v = createContractValidator();
const at = '2026-01-05T08:00:00.000Z';
const envelope = {
  id: 'CP-1:1',
  chargerId: 'CP-1',
  seq: 1,
  occurredAt: at,
  receivedAt: at,
  ocppVersion: '1.6',
  offline: false,
  source: { connectionId: 'c1', frameSeq: 3, messageId: 'm1', action: 'StatusNotification' },
} as const;

describe('conformance: TS types and JSON Schemas agree', () => {
  it('accepts one of every frame record kind', () => {
    const records: OcppFrameRecordV1[] = [
      {
        v: 1,
        chargerId: 'CP-1',
        connectionId: 'c1',
        seq: 0,
        at,
        kind: 'ConnectionOpened',
        protocol: 'ocpp1.6',
      },
      {
        v: 1,
        chargerId: 'CP-1',
        connectionId: 'c1',
        seq: 1,
        at,
        kind: 'Frame',
        direction: 'ChargerToCsms',
        raw: '[2,"1","Heartbeat",{}]',
      },
      {
        v: 1,
        chargerId: 'CP-1',
        connectionId: 'c1',
        seq: 2,
        at,
        kind: 'MirrorGap',
        fromSeq: 2,
        toSeq: 9,
        reason: 'WalFull',
      },
      {
        v: 1,
        chargerId: 'CP-1',
        connectionId: 'c1',
        seq: 10,
        at,
        kind: 'ConnectionClosed',
        code: 1000,
        reason: '',
        initiator: 'Charger',
      },
    ];
    for (const r of records) expect(v.check('ocpp.frames.v1', r)).toMatchObject({ ok: true });
  });

  it('accepts charger events and rejects a missing field', () => {
    const e: ChargerEventV1 = {
      ...envelope,
      type: 'ConnectorStatusReported',
      data: {
        evseId: 1,
        connectorId: 1,
        availability: 'Occupied',
        phase: 'Preparing',
        errorCode: null,
        vendorErrorCode: null,
        info: null,
      },
    };
    expect(v.check('charger-events.v1', e)).toMatchObject({ ok: true });
    const { connectorId: _, ...broken } = e.data;
    expect(v.check('charger-events.v1', { ...e, data: broken }).ok).toBe(false);
  });

  it('accepts a meter sample with and without the Power.Offered added after release', () => {
    const sample = (data: object) => ({
      ...envelope,
      type: 'MeterSampled',
      data: {
        evseId: 1,
        connectorId: 1,
        transactionRef: 'CP-1/7',
        energyWh: 10,
        powerW: 0,
        voltageV: null,
        socPercent: null,
        ...data,
      },
    });
    for (const offered of [{}, { powerOfferedW: null }, { powerOfferedW: 50_000 }])
      expect(v.check('charger-events.v1', sample(offered))).toMatchObject({ ok: true });
    expect(v.check('charger-events.v1', sample({ powerOfferedW: '50kW' })).ok).toBe(false);
  });

  it('accepts attempt and session events', () => {
    const a: AttemptEventV1 = {
      id: 'CP-1:a:1',
      chargerId: 'CP-1',
      seq: 1,
      occurredAt: at,
      type: 'AttemptFailed',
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
        status: 'Failed',
        decidedAt: at,
        failureReason: 'AuthorizationRejected',
        energyWh: 0,
        chargingDurationMs: 0,
        evidence: { chargerEventSeqs: [1, 2] },
      },
    };
    const s: SessionEventV1 = {
      id: 'CP-1:s:1',
      chargerId: 'CP-1',
      seq: 2,
      occurredAt: at,
      type: 'SessionStarted',
      session: {
        sessionId: 'CP-1#s1',
        chargerId: 'CP-1',
        evseId: 1,
        connectorId: 1,
        transactionRef: 'CP-1/7',
        attemptIds: ['CP-1#a1'],
        startedAt: at,
        endedAt: null,
        energyWh: 0,
        endReason: null,
      },
    };
    expect(v.check('attempts.v1', a)).toMatchObject({ ok: true });
    expect(v.check('sessions.v1', s)).toMatchObject({ ok: true });
  });

  it('accepts one of every status observation and rejects a status outside the union', () => {
    const e = { feedId: 'uk-1', polledAt: at } as const;
    const all: StatusObservationV1[] = [
      {
        ...e,
        id: 'uk-1:1',
        seq: 1,
        type: 'EvseStatusObserved',
        evseKey: 'LOC-1/E1',
        status: { kind: 'Ocpi', status: 'Charging' },
        previous: { kind: 'Ocpi', status: 'Available' },
        reportedAt: at,
      },
      {
        ...e,
        id: 'uk-1:2',
        seq: 2,
        type: 'EvseStatusObserved',
        evseKey: 'LOC-1/E2',
        status: { kind: 'Unrecognised', raw: 'WORKING' },
        reportedAt: null,
      },
      {
        ...e,
        id: 'uk-1:3',
        seq: 3,
        type: 'EvseDescribed',
        evseKey: 'LOC-1/E1',
        maxPowerKw: 150,
        accessHours: { kind: 'Weekly', periods: [{ weekday: 1, begin: '06:00', end: '22:00' }] },
      },
      {
        ...e,
        id: 'uk-1:4',
        seq: 4,
        type: 'EvseVanished',
        evseKey: 'LOC-1/E3',
        lastStatus: { kind: 'Ocpi', status: 'OutOfOrder' },
      },
      {
        ...e,
        id: 'uk-1:5',
        seq: 5,
        type: 'DataQualityIssueFound',
        evseKey: null,
        issue: { kind: 'NonStandardStatus', raw: 'WORKING' },
      },
      {
        ...e,
        id: 'uk-1:6',
        seq: 6,
        type: 'FeedPolled',
        outcome: 'Complete',
        failure: null,
        durationMs: 5_866,
        evses: 3_095,
        changed: 98,
        rejected: 0,
        retryAfterMs: null,
        freshness: { medianAgeMinutes: 12, olderThanADay: 3, withoutTimestamp: 0 },
      },
      {
        ...e,
        id: 'uk-1:7',
        seq: 7,
        type: 'FeedPolled',
        outcome: 'Failed',
        failure: 'RateLimited: HTTP 429',
        durationMs: 120,
        evses: 0,
        changed: 0,
        rejected: 0,
        retryAfterMs: 3_600_000,
      },
    ];
    for (const o of all) expect(v.check('status-observations.v1', o)).toMatchObject({ ok: true });
    const bad = { ...all[0], status: { kind: 'Ocpi' } };
    expect(v.check('status-observations.v1', bad)).toMatchObject({ ok: false });
  });

  it('accepts a classification and a reclassification, and rejects a domain outside the five', () => {
    const failure: FailureEventV1['failure'] = {
      attemptId: 'CP-1#a1',
      chargerId: 'CP-1',
      evseId: 1,
      failureReason: 'StoppedBeforeThreshold',
      startedAt: at,
      decidedAt: at,
      domain: 'Unknown',
      unknownReason: 'EitherSideCanStop',
      confidence: 'none',
      mrec: { code: null, unmappedReason: 'NoCodeForCause' },
      rule: 'unknown.no-cause',
      nextAction: 'WatchForRepeats',
      policyVersion: 'attribution/v1',
      revision: 1,
      evidence: { chargerEventSeqs: [3, 7] },
    };
    const events: FailureEventV1[] = [
      { id: 'CP-1:f:1', chargerId: 'CP-1', seq: 1, occurredAt: at, type: 'FailureClassified', failure },
      {
        id: 'CP-1:f:2',
        chargerId: 'CP-1',
        seq: 2,
        occurredAt: at,
        type: 'FailureReclassified',
        failure: {
          ...failure,
          domain: 'Power',
          unknownReason: null,
          confidence: 'direct',
          mrec: { code: 'CX015', unmappedReason: null },
          rule: 'power.stop-reason',
          nextAction: 'CheckSiteSupply',
          revision: 2,
        },
        previous: { domain: 'Unknown', rule: 'unknown.no-cause', revision: 1 },
      },
    ];
    for (const e of events) expect(v.check('failures.v1', e)).toMatchObject({ ok: true });
    const bad = { ...events[0], failure: { ...failure, domain: 'Driver' } };
    expect(v.check('failures.v1', bad)).toMatchObject({ ok: false });
    // The domain is a closed enum, so a tolerant reader refuses it too.
    expect(v.read('failures.v1', bad)).toMatchObject({ ok: false });
  });
});

describe('signals.v1', () => {
  const summary = (): SignalEventV1 => ({
    id: 'CP-1:power:1',
    chargerId: 'CP-1',
    seq: 1,
    occurredAt: at,
    type: 'SessionPowerSummarised',
    session: {
      transactionRef: 'CP-1/7',
      evseId: 1,
      startedAt: null,
      endedAt: at,
      supply: 'Exhausted',
      lowestOfferedW: 0,
      meanOfferedW: 0,
      meanDrawnW: 0,
      referenceW: 50_000,
      chain: 4,
      evidence: { chargerEventSeqs: [3, 9, 15, 21] },
      sourceSeq: 21,
      policyVersion: 'power/v1',
    },
  });

  it('accepts a session power summary, and rejects one without its evidence', () => {
    const e = summary();
    expect(v.check('signals.v1', e)).toMatchObject({ ok: true });
    const { evidence: _, ...bare } = e.session;
    expect(v.check('signals.v1', { ...e, session: bare }).ok).toBe(false);
  });

  it('a tolerant reader accepts a verdict added later; producers and malformed summaries still fail', () => {
    const e = summary();
    const later = { ...e, session: { ...e.session, supply: 'Brownout' } };
    expect(v.check('signals.v1', later).ok).toBe(false);
    expect(v.read('signals.v1', later)).toMatchObject({ ok: true });
    expect(v.read('signals.v1', { ...e, session: { ...e.session, supply: 7 } }).ok).toBe(false);
    const { evidence: _, ...bare } = e.session;
    expect(v.read('signals.v1', { ...e, session: bare }).ok).toBe(false);
    // Only enums marked extensible open up: an unknown event type is still refused.
    expect(v.read('signals.v1', { ...e, type: 'SessionPowerForecast' }).ok).toBe(false);
  });
});

describe('compatibility checker', () => {
  const base: JsonSchema = TOPICS['sessions.v1'];

  it('finds no breaks against itself', () => {
    expect(compareSchemas(base, base)).toEqual([]);
  });

  it('allows adding an optional property and an extensible variant', () => {
    const after: JsonSchema = {
      ...base,
      oneOf: [
        ...(base.oneOf ?? []),
        { type: 'object', properties: { type: { const: 'SessionPaused' } }, required: [] },
      ],
    };
    expect(compareSchemas(base, after)).toEqual([]);
  });

  it('flags removed properties, new required fields, type changes and closed enums', () => {
    const before: JsonSchema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'integer' }, c: { type: 'string', enum: ['x'] } },
      required: ['a'],
    };
    const after: JsonSchema = {
      type: 'object',
      properties: { a: { type: 'integer' }, c: { type: 'string', enum: ['x', 'y'] }, d: { type: 'string' } },
      required: ['a', 'd'],
    };
    const rules = compareSchemas(before, after).map((b) => b.rule);
    expect(rules).toContain('type changed: string → integer');
    expect(rules).toContain('property removed: b');
    expect(rules).toContain('property became required: d');
    expect(rules).toContain('enum value added to a closed enum: y');
  });
});
