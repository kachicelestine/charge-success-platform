import { createContractValidator } from '@csp/event-contracts';
import {
  assurePayments,
  createPaymentAttemptsHandler,
  createPaymentEventsHandler,
  createPaymentSessionsHandler,
  type FindingView,
  flushAllPayments,
  InMemoryPaymentsStore,
  PAYMENT_POLICY_V1,
  paymentQueries,
} from '@csp/payment-assurance';
import { EXPECTED, STARTS_TRANSACTION } from '@csp/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import { gradePayments, PAYMENT_LABELS } from '../src/ground-truth/index.ts';
import {
  PAYMENT_FAULTS,
  type PaymentEntry,
  PROVIDER_FAULTS,
  planFleet,
  playOffline,
  simulatePayments,
  type Webhook,
} from '../src/index.ts';

// Three days: inside the 7-day horizon, so either consumer can lag the other by the whole run. A
// longer run, below, has the attempts consumer lag by more than the horizon.
const SPEC = { ...PAYMENT_FAULTS, chargers: 12, days: 3 };
const PAYMENTS = SPEC.payments;
if (!PAYMENTS) throw new Error('payment-faults has card payments');
const WINDOW = { from: SPEC.start, to: '2030-01-01T00:00:00.000Z', limit: 1e6 };

let run: Awaited<ReturnType<typeof playOffline>>;
let findings: readonly FindingView[];
beforeAll(async () => {
  run = await playOffline(SPEC);
  findings = await run.pipeline.queries.payments.findings(WINDOW);
}, 120_000);

/** A finding's final answer, without its revision. Withdrawn counts as no finding (spec §8). */
const answers = (fs: readonly FindingView[]) =>
  fs
    .filter((f) => f.status !== 'Withdrawn')
    .map((f) => {
      const { revision: _, ...answer } = f;
      return JSON.stringify(answer);
    })
    .sort();

describe('the simulated card-payment provider', () => {
  it("is deterministic: a charger's seed gives the same webhooks and ledger every time", () => {
    const plan = planFleet(SPEC)[0];
    if (!plan) throw new Error('a fleet');
    const mine = run.manifest.filter((m) => m.chargerId === plan.chargerId);
    const once = simulatePayments(PAYMENTS, plan.seed, plan.chargerId, mine, run.pipeline.hashToken);
    const again = simulatePayments(PAYMENTS, plan.seed, plan.chargerId, mine, run.pipeline.hashToken);
    expect(again).toEqual(once);
    expect(run.webhooks.filter((w) => w.event.chargerId === plan.chargerId)).toEqual(once.webhooks);
  });

  it('tells the platform nothing it would not know: opaque references, hashed tokens, no fault', () => {
    for (const { event } of run.webhooks) {
      expect(event.paymentRef).toMatch(/^pay_[0-9a-f]{16}$/);
      expect(event.id).toMatch(/^evt_[0-9a-f]{16}$/);
      expect(event.source).toBe('simulated');
      if (event.type === 'HoldPlaced') expect(event.tokenHash).toMatch(/^tk_[0-9a-f]{16}$/);
    }
    const wire = JSON.stringify(run.webhooks);
    for (const raw of ['TAG-', 'BLOCKED-', 'INVALID-', 'NORESP-', ...PROVIDER_FAULTS])
      expect(wire).not.toContain(raw);
  });

  it('holds money only for a card it approved: no hold for a declined card or a driver with no token', () => {
    const paid = new Set(run.ledger.map((e) => e.behavior));
    for (const b of ['authRejected', 'tapRejectedThenPlug', 'plugAndLeave', 'chargerScreenFrozen'] as const)
      expect(paid.has(b)).toBe(false);
    const tokens = run.manifest.filter((m) => m.token !== null).length;
    expect(run.ledger.filter((e) => e.fault !== 'doubleTap').length).toBeLessThan(tokens);
  });

  it('keeps a ledger that agrees with its webhooks, counting each fact once', () => {
    const sums = new Map<string, { authorised: number; captured: number; released: number }>();
    const seen = new Set<string>();
    for (const { event: e } of run.webhooks) {
      if (seen.has(e.id)) continue; // a redelivery
      seen.add(e.id);
      const s = sums.get(e.paymentRef) ?? { authorised: 0, captured: 0, released: 0 };
      if (e.type === 'HoldPlaced' || e.type === 'HoldIncreased') s.authorised += e.amountMinor;
      else if (e.type === 'Captured') s.captured += e.amountMinor;
      else if (e.type === 'HoldReleased') s.released += e.amountMinor;
      sums.set(e.paymentRef, s);
    }
    expect(sums.size).toBe(run.ledger.length);
    for (const e of run.ledger)
      expect(sums.get(e.paymentRef)).toEqual({
        authorised: e.authorisedMinor,
        captured: e.capturedMinor,
        released: e.releasedMinor,
      });
    expect(seen.size).toBeLessThan(run.webhooks.length); // some were delivered twice
  });

  it('injects each fault only where it can happen, and every kind at least once in this run', () => {
    const fails = (e: PaymentEntry) => EXPECTED[e.behavior].at(-1)?.status === 'Failed';
    for (const e of run.ledger) {
      if (e.fault === 'doubleTap') expect(STARTS_TRANSACTION.has(e.behavior)).toBe(true);
      if (e.fault === 'chargedForNothing') expect(fails(e) && e.behavior !== 'authTimeout').toBe(true);
      if (e.fault === 'overCapture') expect(e.capturedMinor).toBeGreaterThan(e.authorisedMinor);
      if (e.fault === 'paymentTimeout') expect(e.behavior).toBe('authTimeout');
      if (e.fault === 'neverReleased') expect(e.capturedMinor).toBeLessThan(e.authorisedMinor);
    }
    for (const f of PROVIDER_FAULTS) expect(run.ledger.some((e) => e.fault === f)).toBe(true);
  });

  it('never leaves a hold unreleased where the price took all of it', () => {
    // A hold smaller than most charges cost: only the cheap ones can have money left to release.
    const small = { ...PAYMENTS, holdMinor: 300, faults: { neverReleased: 1 } };
    const plan = planFleet(SPEC)[0];
    if (!plan) throw new Error('a fleet');
    const mine = run.manifest.filter((m) => m.chargerId === plan.chargerId);
    const { ledger } = simulatePayments(small, plan.seed, plan.chargerId, mine, run.pipeline.hashToken);
    const unreleased = ledger.filter((e) => e.fault === 'neverReleased');
    expect(unreleased.length).toBeGreaterThan(0);
    for (const e of unreleased) expect(e.capturedMinor).toBeLessThan(e.authorisedMinor);
    expect(ledger.some((e) => e.fault === null && e.capturedMinor === e.authorisedMinor)).toBe(true);
  });
});

describe('who pays, end to end through payment-assurance', () => {
  it('finds every fault with the right kind and money, and flags no hold the provider settled right', () => {
    const g = gradePayments(run.ledger, findings);
    expect(g.falseFindings).toBe(0);
    expect(g.strangers).toBe(0);
    for (const f of PROVIDER_FAULTS) {
      expect(g.byFault[f].injected).toBeGreaterThan(0);
      expect(g.byFault[f], `${f} → ${PAYMENT_LABELS[f].kind}`).toMatchObject({
        found: g.byFault[f].injected,
        missed: 0,
      });
    }
    expect(g.perfect).toBe(true);
    expect([...run.pipeline.stores.payments.payments.values()].every((s) => s.lateFacts === 0)).toBe(true);
  });

  it('counts the money a missed fault holds in the truth, and is not perfect', () => {
    const e = run.ledger.find((x) => x.fault === 'neverReleased');
    if (!e) throw new Error('a neverReleased hold');
    const g = gradePayments([e], []);
    expect(g.byFault.neverReleased).toMatchObject({ injected: 1, found: 0, missed: 1 });
    expect(g.atIssue).toEqual({ refundMinor: 0, releaseMinor: e.authorisedMinor - e.capturedMinor });
    expect(g.perfect).toBe(false);
  });

  it('serves the money at issue the grader expects', async () => {
    const g = gradePayments(run.ledger, findings);
    const summary = await run.pipeline.queries.payments.summary({ from: WINDOW.from, to: WINDOW.to });
    expect(summary.atIssue).toEqual([
      { currency: 'GBP', refundMinor: g.atIssue.refundMinor, releaseMinor: g.atIssue.releaseMinor },
    ]);
  });

  it('gives the same answers when every webhook arrives after every attempt (the payments consumer catching up)', async () => {
    expect(await replay(run, 'webhooks-last')).toEqual(answers(findings));
  });

  it('gives the same answers when every attempt arrives after every webhook (the attempts consumer catching up)', async () => {
    expect(await replay(run, 'webhooks-first')).toEqual(answers(findings));
  });
});

describe('a consumer lagging by more than the 7-day retention', () => {
  // Ten days, with every attempt after every webhook: the payments clock runs up to ten days ahead.
  // Pruning waits for the slower clock (spec §8), so no hold leaves before its attempt arrives. Found
  // by the live demo, which publishes webhooks straight to Kafka while attempts take the pipeline.
  const LONG = { ...PAYMENT_FAULTS, chargers: 6, days: 10 };
  let long: Awaited<ReturnType<typeof playOffline>>;
  beforeAll(async () => {
    long = await playOffline(LONG);
  }, 120_000);

  it('gives the same answers when the attempts consumer catches up from ten days behind', async () => {
    const live = answers(await long.pipeline.queries.payments.findings(WINDOW));
    expect(live.length).toBeGreaterThan(0);
    expect(await replay(long, 'webhooks-first')).toEqual(live);
  });
});

/**
 * The same facts into a fresh payment-assurance, in another order: every webhook, then every message
 * charging-sessions published in the order its outbox holds them, or the other way round.
 */
const replay = async (from: typeof run, order: 'webhooks-last' | 'webhooks-first') => {
  const contracts = createContractValidator();
  const store = new InMemoryPaymentsStore(PAYMENT_POLICY_V1);
  const deps = { apply: assurePayments({ uow: store, policy: PAYMENT_POLICY_V1 }), contracts };
  const handlers: Record<string, (m: { key: string; value: string }[]) => Promise<{ invalid: number }>> = {
    'payment-events.v1': createPaymentEventsHandler(deps),
    'attempts.v1': createPaymentAttemptsHandler(deps),
    'sessions.v1': createPaymentSessionsHandler(deps),
  };
  /** Messages in order, in batches of up to 500 of one topic. */
  const feed = async (messages: readonly { topic: string; key: string; value: string }[]) => {
    let i = 0;
    while (i < messages.length) {
      const topic = (messages[i] as { topic: string }).topic;
      let j = i;
      while (j < messages.length && j - i < 500 && (messages[j] as { topic: string }).topic === topic) j++;
      const handle = handlers[topic];
      if (handle === undefined) throw new Error(`no handler for ${topic}`);
      expect((await handle(messages.slice(i, j).map(({ key, value }) => ({ key, value })))).invalid).toBe(0);
      i = j;
    }
  };
  const charging = from.pipeline.stores.sessions.outbox
    .filter((m) => m.topic === 'attempts.v1' || m.topic === 'sessions.v1')
    .map((m) => ({ topic: m.topic, key: m.key, value: JSON.stringify(m.value) }));
  const facts = from.webhooks.map((w: Webhook) => ({
    topic: 'payment-events.v1',
    key: w.event.chargerId,
    value: JSON.stringify(w.event),
  }));
  await feed(order === 'webhooks-last' ? [...charging, ...facts] : [...facts, ...charging]);
  expect((await flushAllPayments({ uow: store, policy: PAYMENT_POLICY_V1 })()).ok).toBe(true);
  expect([...store.payments.values()].every((s) => s.lateFacts === 0)).toBe(true);
  return answers(await paymentQueries(store).findings(WINDOW));
};

describe('what drivers presented', () => {
  it('records the token each driver paid with, raw, and the energy their charge delivered', () => {
    const prefix: Partial<Record<string, string | null>> = {
      success: 'TAG-',
      authRejected: 'BLOCKED-',
      tapRejectedThenPlug: 'INVALID-',
      authTimeout: 'NORESP-',
      plugAndLeave: null,
      chargerScreenFrozen: null,
    };
    for (const m of run.manifest) {
      const want = prefix[m.behavior];
      if (want === undefined) continue;
      if (want === null) expect(m.token).toBeNull();
      else expect(m.token?.startsWith(want)).toBe(true);
    }
    const success = run.manifest.filter((m) => m.behavior === 'success');
    expect(success.length).toBeGreaterThan(0);
    expect(success.every((m) => m.energyWh > 0)).toBe(true);
  });
});
