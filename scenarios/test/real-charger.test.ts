import type { AttemptView } from '@csp/charging-sessions';
import type { FailureView } from '@csp/diagnostics';
import { describe, expect, it } from 'vitest';
import { gradeRealCharger, LABELS } from '../src/ground-truth/real-charger.ts';
import { messageOf, PLAN, UNKNOWN_TOKEN } from '../src/real-charger/plan.ts';

const attempt = (id: string, startedAt: string, o: Partial<AttemptView> = {}): AttemptView => ({
  attemptId: id,
  chargerId: 'cp001',
  evseId: 1,
  connectorId: 1,
  startedAt,
  trigger: 'PlugIn',
  first: true,
  status: 'Succeeded',
  decidedAt: startedAt,
  failureReason: null,
  energyWh: 432,
  chargingDurationMs: 145_000,
  sessionId: 's',
  policyVersion: 'success-policy/v1',
  evidence: [1],
  ...o,
});
const failure = (attemptId: string, o: Partial<FailureView>): FailureView =>
  ({
    attemptId,
    chargerId: 'cp001',
    evseId: 1,
    failureReason: 'ConnectorFaulted',
    startedAt: '',
    decidedAt: '',
    domain: 'Power',
    unknownReason: null,
    confidence: 'direct',
    mrecCode: 'CX006',
    mrecUnmappedReason: null,
    rule: 'power.fault-code',
    nextAction: 'CheckSiteSupply',
    policyVersion: 'attribution/v2',
    revision: 1,
    evidence: [31],
    ...o,
  }) as FailureView;

describe('the real-charger plan', () => {
  it('labels every scenario it plays, and plays every label', () => {
    expect(PLAN.map((s) => s.name).sort()).toEqual(Object.keys(LABELS).sort());
  });

  it('speaks EVerest’s MQTT interfaces', () => {
    expect(messageOf({ kind: 'fault', errorType: 'MREC6UnderVoltage', raise: true })).toEqual({
      topic: 'everest_external/nodered/1/carsim/error',
      payload: '{"error_type":"MREC6UnderVoltage","raise":"true"}',
    });
    expect(messageOf({ kind: 'token', idToken: UNKNOWN_TOKEN })?.topic).toBe(
      'everest_api/dummy_token_provider/cmd/provide',
    );
    expect(messageOf({ kind: 'wait', ms: 1 })).toBeNull();
    // CitrineOS refuses ISO 14443 tokens that aren't 8 or 14 hex digits with a CALLERROR, not a refusal.
    expect(UNKNOWN_TOKEN).toMatch(/^[0-9A-F]{8}$/);
  });
});

describe('gradeRealCharger', () => {
  const clean = { name: 'clean', from: '2026-12-25T00:00:00.000Z', to: '2026-12-25T00:05:00.000Z' };
  const underVoltage = {
    name: 'under-voltage',
    from: '2026-12-25T00:05:00.000Z',
    to: '2026-12-25T00:08:00.000Z',
  };
  const runs = [clean, underVoltage];

  it('grades the first attempt of each run against its label', () => {
    const graded = gradeRealCharger(
      runs,
      [
        attempt('a1', '2026-12-25T00:00:04.000Z'),
        attempt('a2', '2026-12-25T00:05:04.000Z', { status: 'Failed', failureReason: 'ConnectorFaulted' }),
      ],
      [failure('a2', {})],
    );
    expect(graded.map((g) => [g.name, g.ok, g.why])).toEqual([
      ['clean', true, 'Succeeded (432 Wh)'],
      ['under-voltage', true, 'Failed ConnectorFaulted: Power, power.fault-code, CX006'],
    ]);
  });

  it('fails a wrong domain, a wrong code, a missing case or a missing attempt', () => {
    const failed = attempt('a2', '2026-12-25T00:05:04.000Z', {
      status: 'Failed',
      failureReason: 'ConnectorFaulted',
    });
    const verdict = (f: FailureView[], a: AttemptView[] = [failed]) =>
      gradeRealCharger([underVoltage], a, f)[0]?.ok;
    expect(verdict([failure('a2', { domain: 'Charger', rule: 'charger.fault-code' })])).toBe(false);
    expect(verdict([failure('a2', { mrecCode: 'CX005' })])).toBe(false);
    expect(verdict([])).toBe(false);
    expect(verdict([], [])).toBe(false);
  });

  it('counts the attempts a run produced, so an extra one shows', () => {
    const [g] = gradeRealCharger(
      [clean],
      [attempt('a1', '2026-12-25T00:00:04.000Z'), attempt('a2', '2026-12-25T00:03:00.000Z')],
      [],
    );
    expect(g).toMatchObject({ ok: true, attempts: 2 });
  });
});
