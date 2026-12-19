import { describe, expect, it } from 'vitest';
import { createPayloadValidator } from '../src/index.ts';

const v = createPayloadValidator();

describe('payload validation', () => {
  it('accepts valid 1.6 and 2.0.1 payloads', () => {
    expect(
      v.validate('1.6', 'StatusNotification', 'request', {
        connectorId: 1,
        errorCode: 'NoError',
        status: 'Preparing',
        timestamp: '2026-01-05T08:00:00Z',
      }),
    ).toEqual({ ok: true, value: 'validated' });
    expect(
      v.validate('2.0.1', 'TransactionEvent', 'request', {
        eventType: 'Started',
        timestamp: '2026-01-05T08:00:00.000Z',
        triggerReason: 'CablePluggedIn',
        seqNo: 0,
        transactionInfo: { transactionId: 'tx-1', chargingState: 'EVConnected' },
        evse: { id: 1, connectorId: 1 },
      }),
    ).toEqual({ ok: true, value: 'validated' });
  });

  it('reports violations with a path', () => {
    const r = v.validate('1.6', 'StartTransaction', 'request', { connectorId: 0, idTag: 'A', meterStart: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.errors.length).toBeGreaterThan(0);
  });

  it('passes vendor extensions and unknown actions through', () => {
    expect(v.validate('2.0.1', 'Heartbeat', 'request', { customData: { vendorId: 'x' } }).ok).toBe(true);
    expect(v.validate('1.6', 'DataTransfer', 'request', { vendorId: 'x' })).toEqual({
      ok: true,
      value: 'unvalidated',
    });
  });

  it('rejects malformed timestamps', () => {
    expect(v.validate('2.0.1', 'Heartbeat', 'response', { currentTime: 'yesterday' }).ok).toBe(false);
  });
});
