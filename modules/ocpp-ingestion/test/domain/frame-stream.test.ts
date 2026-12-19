import { ChargerId, unwrap } from '@csp/shared-kernel';
import { offlineCharger, specify } from '@csp/testing';
import { describe, expect, it } from 'vitest';
import { acceptRecord, emptyFrameStream, type FrameStream } from '../../src/domain/frame-stream.ts';
import type { InboundRecord } from '../../src/domain/model.ts';
import { DEFAULT_INGESTION_POLICY, type IngestionEvent } from '../../src/domain/work.ts';
import { deps, knownClock, run, toRecord } from '../support.ts';

const START = '2026-01-05T08:00:00.000Z';
const CP = 'CP-001';

const spec = specify<FrameStream, InboundRecord, IngestionEvent>({
  initial: () => emptyFrameStream(unwrap(ChargerId(CP))),
  apply: (s, r) => {
    const out = acceptRecord(s, r, deps);
    return { state: out.stream, events: out.events };
  },
});
/** Starts from a charger whose clock is known, for examples that are not about timing. */
const seen = specify<FrameStream, InboundRecord, IngestionEvent>({
  initial: () => knownClock(CP),
  apply: (s, r) => {
    const out = acceptRecord(s, r, deps);
    return { state: out.stream, events: out.events };
  },
});
const published = (events: readonly IngestionEvent[]) =>
  events.flatMap((e) => (e.type === 'ChargerEventNormalised' ? [e.event] : []));

describe('FrameStream — OCPP 1.6', () => {
  it('turns a successful 1.6 session into canonical events, in order, with gap-free seq', async () => {
    const sim = offlineCharger({ chargerId: CP, version: '1.6', start: START });
    const c = sim.charger;
    await c.connect();
    await c.boot();
    await c.status(1, 'Available');
    c.advance(60_000);
    await c.status(1, 'Preparing');
    await c.authorize('TAG-1');
    const tx = await c.startTransaction(1, 'TAG-1', 1_000);
    c.advance(5 * 60_000);
    await c.meter(1, { energyWh: 5_000, powerW: 48_000 });
    await c.stopTransaction(1, 9_000, 'EVDisconnected');

    const { events } = run(CP, sim.recorder.records);
    expect(events.map((e) => e.type)).toEqual([
      'ChargerConnected',
      'ChargerBooted',
      'ConnectorStatusReported',
      'ConnectorStatusReported',
      'AuthorizationResolved',
      'AuthorizationResolved',
      'TransactionStarted',
      'MeterSampled',
      'TransactionEnded',
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const started = events.find((e) => e.type === 'TransactionStarted');
    expect(started?.data).toMatchObject({
      transactionRef: `${CP}/${tx?.txId}`,
      evseId: 1,
      connectorId: 1,
      meterStartWh: 1_000,
    });
    const ended = events.at(-1);
    expect(ended?.data).toMatchObject({
      transactionRef: `${CP}/${tx?.txId}`,
      meterStopWh: 9_000,
      stopReason: 'EVDisconnected',
    });
    const status = events[3];
    expect(status?.data).toMatchObject({ availability: 'Occupied', phase: 'Preparing', errorCode: null });
  });

  it('never publishes raw ID tokens', async () => {
    const sim = offlineCharger({ chargerId: CP, version: '1.6', start: START });
    await sim.charger.connect();
    await sim.charger.authorize('SECRET-TAG');
    const { events } = run(CP, sim.recorder.records);
    expect(JSON.stringify(events)).not.toContain('SECRET-TAG');
  });

  it('reports a rejected authorization with its OCPP status', async () => {
    const sim = offlineCharger({ chargerId: CP, version: '1.6', start: START });
    await sim.charger.connect();
    await sim.charger.authorize('BLOCKED-7');
    const auth = run(CP, sim.recorder.records, knownClock(CP)).events.find(
      (e) => e.type === 'AuthorizationResolved',
    );
    expect(auth?.data).toMatchObject({ accepted: false, status: 'Blocked', via: 'Authorize' });
  });

  it('times out a call the CSMS never answers, by event time', async () => {
    const sim = offlineCharger({ chargerId: CP, version: '1.6', start: START });
    const c = sim.charger;
    await c.connect();
    await c.status(1, 'Preparing');
    await c.authorize('NORESP-1');
    c.advance(90_000);
    await c.status(1, 'Available');
    const { events } = run(CP, sim.recorder.records);
    const timeout = events.find((e) => e.type === 'OcppCallTimedOut');
    expect(timeout?.data).toEqual({ action: 'Authorize', direction: 'ChargerToCsms' });
    expect(timeout?.occurredAt).toBe(Date.parse(START) + 60_000);
  });

  it('records a CALLERROR against the call it answers', () => {
    const at = Date.parse(START);
    const frame = (seq: number, direction: 'ChargerToCsms' | 'CsmsToCharger', raw: string) =>
      toRecord({
        v: 1,
        chargerId: CP,
        connectionId: 'c1',
        seq,
        at: new Date(at + seq).toISOString(),
        kind: 'Frame',
        direction,
        raw,
      });
    const { events } = seen
      .given(
        toRecord({
          v: 1,
          chargerId: CP,
          connectionId: 'c1',
          seq: 0,
          at: START,
          kind: 'ConnectionOpened',
          protocol: 'ocpp1.6',
        }),
      )
      .when(
        frame(1, 'ChargerToCsms', '[2,"9","Authorize",{"idTag":"A"}]'),
        frame(2, 'CsmsToCharger', '[4,"9","InternalError","",{}]'),
      );
    expect(published(events).map((e) => [e.type, e.data])).toEqual([
      ['OcppCallFailed', { action: 'Authorize', direction: 'ChargerToCsms', errorCode: 'InternalError' }],
    ]);
  });

  it('dates timestamp-less messages with the charger clock skew', () => {
    // The charger clock runs 1 hour behind the gateway.
    const skew = 3_600_000;
    const recv = Date.parse(START);
    const rec = (seq: number, raw: string, receivedAt: number) =>
      toRecord({
        v: 1,
        chargerId: CP,
        connectionId: 'c1',
        seq,
        at: new Date(receivedAt).toISOString(),
        kind: 'Frame',
        direction: 'ChargerToCsms',
        raw,
      });
    const { events } = spec
      .given(
        toRecord({
          v: 1,
          chargerId: CP,
          connectionId: 'c1',
          seq: 0,
          at: START,
          kind: 'ConnectionOpened',
          protocol: 'ocpp1.6',
        }),
      )
      .when(
        rec(
          1,
          `[2,"1","StatusNotification",{"connectorId":1,"errorCode":"NoError","status":"Available","timestamp":"${new Date(recv - skew).toISOString()}"}]`,
          recv,
        ),
        rec(2, '[2,"2","Heartbeat",{}]', recv + 30_000),
      );
    const heartbeat = published(events).find((e) => e.type === 'HeartbeatObserved');
    expect(heartbeat?.occurredAt).toBe(recv + 30_000 - skew);
  });
});

describe('FrameStream — OCPP 2.0.1', () => {
  it('reports each seqNo gap exactly once', async () => {
    const sim = offlineCharger({ chargerId: CP, version: '2.0.1', start: START });
    const c = sim.charger;
    await c.connect();
    await c.status(1, 'Preparing');
    await c.startTransaction(1, 'TAG-2', 0);
    c.advance(60_000);
    await c.meter(1, { energyWh: 500, powerW: 30_000 });
    c.dropTransactionMessages(1, 3);
    c.advance(60_000);
    await c.meter(1, { energyWh: 1_500, powerW: 30_000 });
    await c.meter(1, { energyWh: 2_000, powerW: 30_000 });
    await c.stopTransaction(1, 2_500, 'EVDisconnected');

    const { events } = run(CP, sim.recorder.records);
    const gaps = events.filter((e) => e.type === 'SequenceGapDetected');
    expect(gaps.map((g) => g.data)).toEqual([
      { transactionRef: expect.stringContaining(CP), expectedSeqNo: 2, receivedSeqNo: 5 },
    ]);
    expect(events.filter((e) => e.type === 'ChargingStateChanged').map((e) => e.data.state)).toEqual([
      'EVConnected',
      'Charging',
      'Idle',
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'TransactionEnded',
      data: { meterStopWh: 2_500, stopReason: 'EVDisconnected' },
    });
  });

  it('keeps the charger timestamp of offline-queued events and tags them', () => {
    const recv = Date.parse(START);
    const queuedAt = '2026-01-05T06:30:00.000Z'; // happened 90 minutes before the link came back
    const { events } = seen
      .given(
        toRecord({
          v: 1,
          chargerId: CP,
          connectionId: 'c1',
          seq: 0,
          at: START,
          kind: 'ConnectionOpened',
          protocol: 'ocpp2.0.1',
        }),
      )
      .when(
        toRecord({
          v: 1,
          chargerId: CP,
          connectionId: 'c1',
          seq: 1,
          at: new Date(recv).toISOString(),
          kind: 'Frame',
          direction: 'ChargerToCsms',
          raw: JSON.stringify([
            2,
            '1',
            'TransactionEvent',
            {
              eventType: 'Started',
              timestamp: queuedAt,
              triggerReason: 'CablePluggedIn',
              seqNo: 0,
              offline: true,
              transactionInfo: { transactionId: 'T-1' },
              evse: { id: 2, connectorId: 1 },
            },
          ]),
        }),
      );
    const started = published(events).find((e) => e.type === 'TransactionStarted');
    expect(started).toMatchObject({ offline: true, occurredAt: Date.parse(queuedAt), data: { evseId: 2 } });
  });

  it('turns NotifyEvent tech codes into device events', async () => {
    const sim = offlineCharger({ chargerId: CP, version: '2.0.1', start: START });
    await sim.charger.connect();
    await sim.charger.status(1, 'Faulted', { errorCode: 'ConnectorLockFailure', vendorErrorCode: 'CX001' });
    const device = run(CP, sim.recorder.records).events.find((e) => e.type === 'DeviceEventReported');
    expect(device?.data).toMatchObject({
      evseId: 1,
      component: 'Connector',
      techCode: 'CX001',
      cleared: false,
    });
  });
});

describe('FrameStream — mirror integrity', () => {
  const open = toRecord({
    v: 1,
    chargerId: CP,
    connectionId: 'c1',
    seq: 0,
    at: START,
    kind: 'ConnectionOpened',
    protocol: 'ocpp1.6',
  });
  const hb = (seq: number) =>
    toRecord({
      v: 1,
      chargerId: CP,
      connectionId: 'c1',
      seq,
      at: START,
      kind: 'Frame',
      direction: 'ChargerToCsms',
      raw: `[2,"${seq}","Heartbeat",{}]`,
    });

  it('drops a replayed record silently', () => {
    const { events } = spec.given(open, hb(1)).when(hb(1));
    expect(events).toEqual([{ type: 'ReplayDropped', connectionId: 'c1', seq: 1 }]);
  });

  it('reports a hole in the gateway sequence', () => {
    const { events } = seen.given(open, hb(1)).when(hb(5));
    expect(published(events).map((e) => [e.type, e.data])).toEqual([
      ['MirrorGapDetected', { connectionId: 'c1', fromSeq: 2, toSeq: 4 }],
      ['HeartbeatObserved', {}],
    ]);
  });

  it('rejects malformed frames without publishing anything', () => {
    const bad = toRecord({
      v: 1,
      chargerId: CP,
      connectionId: 'c1',
      seq: 1,
      at: START,
      kind: 'Frame',
      direction: 'ChargerToCsms',
      raw: '{nope',
    });
    const { events, state } = spec.given(open).when(bad);
    expect(events).toEqual([{ type: 'FrameRejected', connectionId: 'c1', seq: 1, reason: 'NotJson' }]);
    expect(state.connections).toEqual([{ id: 'c1', lastSeq: 1 }]);
  });
});

describe('FrameStream — one timeline per charger (invariant 6)', () => {
  // The charger's clock is 9 months behind the gateway: a reset RTC, or an accelerated simulation.
  const SKEW = 270 * 86_400_000;
  const recv0 = Date.parse(START);
  const rec = (seq: number, offsetMs: number, direction: 'ChargerToCsms' | 'CsmsToCharger', raw: string) =>
    toRecord({
      v: 1,
      chargerId: CP,
      connectionId: 'c1',
      seq,
      at: new Date(recv0 + offsetMs).toISOString(),
      kind: 'Frame',
      direction,
      raw,
    });
  const open = toRecord({
    v: 1,
    chargerId: CP,
    connectionId: 'c1',
    seq: 0,
    at: START,
    kind: 'ConnectionOpened',
    protocol: 'ocpp1.6',
  });
  const chargerTime = (offsetMs: number) => new Date(recv0 + offsetMs - SKEW).toISOString();
  const status = (seq: number, offsetMs: number, s: string) =>
    rec(
      seq,
      offsetMs,
      'ChargerToCsms',
      `[2,"s${seq}","StatusNotification",{"connectorId":1,"errorCode":"NoError","status":"${s}","timestamp":"${chargerTime(offsetMs)}"}]`,
    );

  it('holds events until the first charger timestamp, then dates them on the charger clock', () => {
    const boot = rec(
      1,
      5,
      'ChargerToCsms',
      '[2,"b1","BootNotification",{"chargePointVendor":"V","chargePointModel":"M"}]',
    );
    const bootOk = rec(
      2,
      9,
      'CsmsToCharger',
      `[3,"b1",{"status":"Accepted","currentTime":"${START}","interval":300}]`,
    );
    const first = spec.given().when(open, boot, bootOk);
    expect(published(first.events)).toEqual([]);
    expect(first.state.held).toHaveLength(2);

    const { events, state } = spec.given(open, boot, bootOk).when(status(3, 20, 'Available'));
    expect(published(events).map((e) => [e.type, e.seq, e.occurredAt])).toEqual([
      ['ChargerConnected', 1, recv0 - SKEW],
      ['ChargerBooted', 2, recv0 + 5 - SKEW],
      ['ConnectorStatusReported', 3, recv0 + 20 - SKEW],
    ]);
    // Transport facts stay with the record that carried them.
    expect(published(events).map((e) => [e.receivedAt, e.source.frameSeq])).toEqual([
      [recv0, 0],
      [recv0 + 5, 1],
      [recv0 + 20, 3],
    ]);
    expect(state.held).toEqual([]);
  });

  it('keeps correlating calls when the charger clock is far behind the receive clock', () => {
    const { events } = spec
      .given(
        open,
        rec(
          1,
          5,
          'ChargerToCsms',
          '[2,"b1","BootNotification",{"chargePointVendor":"V","chargePointModel":"M"}]',
        ),
      )
      .when(
        rec(2, 9, 'CsmsToCharger', `[3,"b1",{"status":"Accepted","currentTime":"${START}","interval":300}]`),
        status(3, 20, 'Preparing'),
        rec(4, 22, 'CsmsToCharger', '[3,"s3",{}]'),
        rec(5, 30, 'ChargerToCsms', '[2,"a1","Authorize",{"idTag":"TAG-1"}]'),
        rec(6, 35, 'CsmsToCharger', '[3,"a1",{"idTagInfo":{"status":"Accepted"}}]'),
      );
    expect(events.filter((e) => e.type !== 'ChargerEventNormalised')).toEqual([]);
    const auth = published(events).find((e) => e.type === 'AuthorizationResolved');
    expect(auth).toMatchObject({ occurredAt: recv0 + 30 - SKEW, data: { accepted: true } });
    expect(published(events).some((e) => e.type === 'OcppCallTimedOut')).toBe(false);
  });

  it('assumes the receive clock once the wait bound passes without a timestamp', () => {
    const hb = (seq: number, offsetMs: number) =>
      rec(seq, offsetMs, 'ChargerToCsms', `[2,"h${seq}","Heartbeat",{}]`);
    const waited = DEFAULT_INGESTION_POLICY.clockWaitMs;
    expect(published(spec.given(open).when(hb(1, waited - 1)).events)).toEqual([]);
    const { events, state } = spec.given(open, hb(1, waited - 1)).when(hb(2, waited));
    expect(published(events).map((e) => [e.type, e.occurredAt])).toEqual([
      ['ChargerConnected', recv0],
      ['HeartbeatObserved', recv0 + waited - 1],
      ['HeartbeatObserved', recv0 + waited],
    ]);
    expect(state.skewMs).toBe(0);
  });

  it('releases held events when the connection closes', () => {
    const closed = toRecord({
      v: 1,
      chargerId: CP,
      connectionId: 'c1',
      seq: 1,
      at: new Date(recv0 + 50).toISOString(),
      kind: 'ConnectionClosed',
      code: 1006,
      reason: '',
      initiator: 'Charger',
    });
    const { events } = spec.given().when(open, closed);
    expect(published(events).map((e) => e.type)).toEqual(['ChargerConnected', 'ChargerDisconnected']);
  });
});

describe('FrameStream — call tracking (invariant 7)', () => {
  const open = toRecord({
    v: 1,
    chargerId: CP,
    connectionId: 'c1',
    seq: 0,
    at: START,
    kind: 'ConnectionOpened',
    protocol: 'ocpp1.6',
  });
  const at = Date.parse(START);
  const frame = (
    seq: number,
    direction: 'ChargerToCsms' | 'CsmsToCharger',
    raw: string,
    offsetMs = seq * 1_000,
  ) =>
    toRecord({
      v: 1,
      chargerId: CP,
      connectionId: 'c1',
      seq,
      at: new Date(at + offsetMs).toISOString(),
      kind: 'Frame',
      direction,
      raw,
    });

  it('answers to calls it does not interpret are not anomalies; answers to unknown calls are', () => {
    const { events } = seen
      .given(open)
      .when(
        frame(1, 'ChargerToCsms', '[2,"1","Heartbeat",{}]'),
        frame(2, 'CsmsToCharger', `[3,"1",{"currentTime":"${START}"}]`),
        frame(3, 'ChargerToCsms', '[2,"2","DataTransfer",{"vendorId":"X"}]'),
        frame(4, 'CsmsToCharger', '[3,"2",{"status":"Accepted"}]'),
        frame(5, 'CsmsToCharger', '[3,"never-sent",{}]'),
      );
    expect(events.filter((e) => e.type !== 'ChargerEventNormalised')).toEqual([
      { type: 'UncorrelatedResponse', messageId: 'never-sent', direction: 'CsmsToCharger' },
    ]);
  });

  it('times out an unanswered call of any action', () => {
    const { events } = seen
      .given(open)
      .when(
        frame(1, 'ChargerToCsms', '[2,"1","DataTransfer",{"vendorId":"X"}]'),
        frame(
          2,
          'ChargerToCsms',
          `[2,"2","StatusNotification",{"connectorId":1,"errorCode":"NoError","status":"Available","timestamp":"${new Date(at + 90_000).toISOString()}"}]`,
          90_000,
        ),
      );
    expect(published(events).map((e) => [e.type, e.occurredAt])).toEqual([
      ['OcppCallTimedOut', at + 1_000 + DEFAULT_INGESTION_POLICY.callTimeoutMs],
      ['ConnectorStatusReported', at + 90_000],
    ]);
  });

  it('times an offline-queued call from when it was sent, and dates its result by its event time', () => {
    const queuedAt = '2026-01-05T06:30:00.000Z';
    const open201 = toRecord({
      v: 1,
      chargerId: CP,
      connectionId: 'c1',
      seq: 0,
      at: START,
      kind: 'ConnectionOpened',
      protocol: 'ocpp2.0.1',
    });
    const tx = JSON.stringify([
      2,
      'q1',
      'TransactionEvent',
      {
        eventType: 'Started',
        timestamp: queuedAt,
        triggerReason: 'Authorized',
        seqNo: 0,
        offline: true,
        transactionInfo: { transactionId: 'T-9' },
        idToken: { idToken: 'TAG-9', type: 'ISO14443' },
        evse: { id: 1, connectorId: 1 },
      },
    ]);
    const { events } = seen
      .given(open201)
      .when(
        frame(1, 'ChargerToCsms', tx),
        frame(2, 'CsmsToCharger', '[3,"q1",{"idTokenInfo":{"status":"Accepted"}}]'),
      );
    expect(events.filter((e) => e.type !== 'ChargerEventNormalised')).toEqual([]);
    expect(published(events).some((e) => e.type === 'OcppCallTimedOut')).toBe(false);
    expect(published(events).find((e) => e.type === 'AuthorizationResolved')?.occurredAt).toBe(
      Date.parse(queuedAt),
    );
  });
});
