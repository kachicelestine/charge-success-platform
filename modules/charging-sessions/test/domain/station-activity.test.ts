import { type Behavior, EXPECTED } from '@csp/testing';
import { describe, expect, it } from 'vitest';
import { decided, fold, observe, playBehaviors } from '../support.ts';

const CP = 'CP-SPEC';

describe.each(['1.6', '2.0.1'] as const)('StationActivity over OCPP %s', (version) => {
  const outcomesOf = async (behaviors: readonly Behavior[]) => {
    const { events, state } = fold(CP, await observe(await playBehaviors(CP, version, behaviors)));
    return { attempts: decided(events), events, state };
  };

  for (const b of Object.keys(EXPECTED) as Behavior[]) {
    it(`${b}: counts exactly ${EXPECTED[b].length} attempt(s) with the expected outcome`, async () => {
      const { attempts } = await outcomesOf([b]);
      expect(attempts.map((a) => ({ status: a.status, reason: a.failureReason, first: a.first }))).toEqual(
        EXPECTED[b],
      );
    });
  }

  it('links a successful attempt to its session and records energy and evidence', async () => {
    const { attempts, events } = await outcomesOf(['success']);
    const [a] = attempts;
    expect(a).toMatchObject({
      status: 'Succeeded',
      trigger: 'PlugIn',
      evseId: 1,
      policyVersion: 'success-policy/v1',
    });
    expect(a?.energyWh).toBeGreaterThanOrEqual(200);
    expect(a?.chargingDurationMs).toBeGreaterThanOrEqual(120_000);
    expect(a?.evidence.length).toBeGreaterThan(2);
    const ended = events.find((e) => e.type === 'SessionEnded');
    expect(ended?.type === 'SessionEnded' && ended.session.attemptIds).toEqual([a?.id]);
    expect(ended?.type === 'SessionEnded' && ended.session.energyWh).toBe(4_800);
  });

  it('binds a card tap to the connector plugged in right after (one attempt, trigger Authorize)', async () => {
    const { attempts } = await outcomesOf(['tapFirstSuccess']);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      trigger: 'Authorize',
      evseId: 1,
      connectorId: 1,
      status: 'Succeeded',
    });
  });

  it('leaves the aggregate clean after every decided attempt', async () => {
    const { state } = await outcomesOf(['success', 'authTimeout', 'connectorFault']);
    expect(state.unbound).toBeNull();
    expect(state.connectors.every((c) => c.attempt === null && c.session === null)).toBe(true);
  });

  it('is idempotent: re-applying the same events changes nothing', async () => {
    const observations = await observe(await playBehaviors(CP, version, ['success', 'authRejected']));
    const once = fold(CP, observations);
    const twice = fold(CP, [...observations, ...observations]);
    expect(twice.events).toEqual(once.events);
    expect(twice.state).toEqual(once.state);
  });
});
