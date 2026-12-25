import {
  type AttemptEventV1,
  createContractValidator,
  type PaymentEventV1,
  type SessionEventV1,
} from '@csp/event-contracts';
import { describe, expect, it } from 'vitest';
import {
  createPaymentAttemptsHandler,
  createPaymentEventsHandler,
  createPaymentSessionsHandler,
} from '../../src/adapters/inbound/batch-handlers.ts';
import { InMemoryPaymentsStore } from '../../src/adapters/outbound/in-memory-payments-store.ts';
import { assurePayments, flushAllPayments } from '../../src/application/commands/assure-payments.ts';
import { P } from '../support.ts';

const contracts = createContractValidator();
const iso = (min: number) => new Date(Date.parse('2026-03-02T08:00:00.000Z') + min * 60_000).toISOString();
const msg = (v: unknown) => ({ key: 'CP-1', value: JSON.stringify(v) });

const pay = (
  id: string,
  type: PaymentEventV1['type'],
  min: number,
  amountMinor: number,
  extra: object = {},
) =>
  ({
    id,
    chargerId: 'CP-1',
    occurredAt: iso(min),
    source: 'simulated',
    paymentRef: 'pay-1',
    type,
    amountMinor,
    currency: 'GBP',
    ...(type === 'HoldPlaced' ? { evseId: 1, tokenHash: 'tk_1' } : {}),
    ...extra,
  }) as PaymentEventV1;

const attempt = (seq: number, type: AttemptEventV1['type'], decided: boolean): AttemptEventV1 => ({
  id: `CP-1:a:${seq}`,
  chargerId: 'CP-1',
  seq,
  occurredAt: iso(decided ? 4 : 0),
  type,
  attempt: {
    attemptId: 'CP-1:at:1',
    chargerId: 'CP-1',
    evseId: 1,
    connectorId: 1,
    startedAt: iso(0),
    trigger: 'Authorize',
    first: true,
    policyVersion: 'success-policy/v1',
    tokenHash: 'tk_1',
    sessionId: 'CP-1:s:1',
    status: decided ? 'Failed' : 'Open',
    decidedAt: decided ? iso(4) : null,
    failureReason: decided ? 'NoEnergyDelivered' : null,
    energyWh: 0,
    chargingDurationMs: 0,
    evidence: { chargerEventSeqs: [3, 4] },
  },
});

const session = (seq: number, ended: boolean): SessionEventV1 => ({
  id: `CP-1:s:${seq}`,
  chargerId: 'CP-1',
  seq,
  occurredAt: iso(ended ? 4 : 0),
  type: ended ? 'SessionEnded' : 'SessionStarted',
  session: {
    sessionId: 'CP-1:s:1',
    chargerId: 'CP-1',
    evseId: 1,
    connectorId: 1,
    transactionRef: 'tx-1',
    attemptIds: ['CP-1:at:1'],
    startedAt: iso(0),
    endedAt: ended ? iso(4) : null,
    energyWh: 0,
    endReason: ended ? 'Local' : null,
  },
});

describe('inbound adapters', () => {
  it('reads all three topics into one station and finds the charge for nothing', async () => {
    const store = new InMemoryPaymentsStore(P);
    const apply = assurePayments({ uow: store, policy: P });
    const deps = { apply, contracts };
    await createPaymentEventsHandler(deps)([
      msg(pay('e1', 'HoldPlaced', 0, 5_000)),
      msg(pay('e2', 'Captured', 5, 5_000)),
    ]);
    await createPaymentAttemptsHandler(deps)([
      msg(attempt(1, 'AttemptStarted', false)),
      msg(attempt(2, 'AttemptFailed', true)),
    ]);
    await createPaymentSessionsHandler(deps)([msg(session(1, false)), msg(session(2, true))]);
    await flushAllPayments({ uow: store, policy: P })();
    expect(
      [...store.views.values()].map((v) => [v.kind, v.attempt.attemptId, v.evidence.chargerEventSeqs]),
    ).toEqual([['ChargedForFailedAttempt', 'CP-1:at:1', [3, 4]]]);
    expect(store.outbox.map((m) => contracts.check('payment-findings.v1', m.value).ok)).toEqual([true]);
  });

  it('counts what breaks the contract or the money rules, and reads a payment source added later', async () => {
    const store = new InMemoryPaymentsStore(P);
    const reasons: string[] = [];
    const deps = {
      apply: assurePayments({ uow: store, policy: P }),
      contracts,
      onInvalid: (r: string) => reasons.push(r),
    };
    const r = await createPaymentEventsHandler(deps)([
      { key: 'CP-1', value: 'not json' },
      msg(pay('e1', 'Captured', 0, 12.5)),
      msg(pay('e2', 'Captured', 0, 100, { currency: 'pounds' })),
      msg(pay('e3', 'HoldPlaced', 0, 5_000, { source: 'ocpi-cdr' })),
    ]);
    expect(r).toEqual({ emitted: 0, invalid: 3, chargers: 1, late: 0, refused: 0 });
    expect(reasons[0]).toBe('NotJson');
    expect(reasons[2]).toBe('InvalidCurrencyCode');
    expect(store.payments.get('CP-1' as never)?.holds.map((h) => h.paymentRef)).toEqual(['pay-1']);
  });

  it('reports a charger ID outside the identity rules as invalid on every topic, never drops it quietly', async () => {
    const store = new InMemoryPaymentsStore(P);
    const reasons: string[] = [];
    const deps = {
      apply: assurePayments({ uow: store, policy: P }),
      contracts,
      onInvalid: (r: string) => reasons.push(r),
    };
    const bad = (v: { chargerId: string }) => msg({ ...v, chargerId: 'CP/1' });
    expect(await createPaymentEventsHandler(deps)([bad(pay('e1', 'HoldPlaced', 0, 5_000))])).toEqual({
      emitted: 0,
      invalid: 1,
      chargers: 0,
      late: 0,
      refused: 0,
    });
    expect(
      (await createPaymentAttemptsHandler(deps)([bad(attempt(1, 'AttemptStarted', false))])).invalid,
    ).toBe(1);
    expect((await createPaymentSessionsHandler(deps)([bad(session(1, false))])).invalid).toBe(1);
    expect(reasons).toEqual(Array(3).fill('InvalidChargerId: "CP/1"'));
    expect(store.payments.size).toBe(0);
  });

  it('reads an attempt whose trigger a later producer added: extensible values are let through', async () => {
    const store = new InMemoryPaymentsStore(P);
    const deps = { apply: assurePayments({ uow: store, policy: P }), contracts };
    const started = attempt(1, 'AttemptStarted', false);
    const r = await createPaymentAttemptsHandler(deps)([
      msg({ ...started, attempt: { ...started.attempt, trigger: 'PlugAndChargeContract' } }),
    ]);
    expect(r).toEqual({ emitted: 0, invalid: 0, chargers: 1, late: 0, refused: 0 });
    expect(store.payments.get('CP-1' as never)?.attempts.map((a) => a.attemptId)).toEqual(['CP-1:at:1']);
  });
});
