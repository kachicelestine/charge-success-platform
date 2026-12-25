import { beforeEach, describe, expect, it } from 'vitest';
import { byCode, type KnownAttempt, type KnownSession, type PaymentFact } from '../../src/domain/facts.ts';
import { sameAnswer } from '../../src/domain/findings.ts';
import {
  addFact,
  anchorOf,
  type Hold,
  MAX_FACTS_PER_HOLD,
  newHold,
  placement,
  totals,
} from '../../src/domain/hold.ts';
import { matchHold, sessionOf } from '../../src/domain/matching.ts';
import { Currency, exactMinor, MAX_AMOUNT_MINOR, minorUnits, sumMinor } from '../../src/domain/money.ts';
import type { PaymentInput } from '../../src/domain/station-payments.ts';
import {
  at,
  attempt,
  attemptOf,
  capture,
  FLUSH,
  fact,
  hold,
  MIN,
  P,
  refund,
  release,
  resetIds,
  resetSeqs,
  run,
  SEC,
  tick,
} from '../support.ts';

beforeEach(() => {
  resetIds();
  resetSeqs();
});

const factOf = (i: PaymentInput): PaymentFact => (i as Extract<PaymentInput, { kind: 'Payment' }>).fact;
const holdOf = (...inputs: PaymentInput[]): Hold => {
  const [first, ...rest] = inputs.map(factOf);
  let h = newHold(first as PaymentFact);
  for (const f of rest) h = addFact(h, f) ?? h;
  return h;
};

describe('money', () => {
  it('a currency is exactly three capital letters', () => {
    expect(Currency('GBP')).toEqual({ ok: true, value: 'GBP' });
    for (const bad of ['gbp', 'GB', 'GBPX', 'XGBP', ' GBP', ['GBP'], 42, null])
      expect(Currency(bad)).toEqual({ ok: false, error: { kind: 'InvalidCurrency', value: bad } });
  });

  it('an amount is a whole number of minor units from 0 to the bound', () => {
    expect(minorUnits(0)).toEqual({ ok: true, value: 0 });
    expect(minorUnits(5_000)).toEqual({ ok: true, value: 5_000 });
    expect(minorUnits(MAX_AMOUNT_MINOR)).toEqual({ ok: true, value: MAX_AMOUNT_MINOR });
    for (const bad of [-1, 1.5, '150', Number.NaN, Number.POSITIVE_INFINITY, MAX_AMOUNT_MINOR + 1, 2 ** 53])
      expect(minorUnits(bad)).toEqual({ ok: false, error: { kind: 'InvalidAmount', value: bad } });
  });

  it("a hold's sums stay exact: a full hold at the bound is far inside the safe integers", () => {
    expect(Number.isSafeInteger(MAX_FACTS_PER_HOLD * MAX_AMOUNT_MINOR * 2)).toBe(true);
  });

  it('a read-side total is exact or an error, never rounded', () => {
    expect(sumMinor(Number.MAX_SAFE_INTEGER - 2, 2)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => sumMinor(Number.MAX_SAFE_INTEGER, 2)).toThrow(/a money total passed 9007199254740991/);
    expect(exactMinor('0')).toBe(0);
    expect(exactMinor('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => exactMinor('9007199254740993')).toThrow(/9007199254740993 minor units can't be represented/);
    expect(() => exactMinor('-1')).toThrow(RangeError);
  });
});

describe('ordering', () => {
  it('compares strings by code point, as Postgres COLLATE "C" does in UTF-8', () => {
    expect(byCode('\uE000', '\u{10000}')).toBe(-1);
    expect(byCode('\u{10000}', '\uE000')).toBe(1);
    expect(byCode('\uD7FF', '\uE000')).toBe(-1);
    expect(byCode('\u{10000}', '\u{10001}')).toBe(-1);
    expect(byCode('pay-1', 'pay-1')).toBe(0);
    expect(byCode('pay', 'pay-1')).toBe(-1);
    expect(byCode('pay-1', 'pay')).toBe(1);
    expect(byCode('pay-2', 'pay-10')).toBe(1);
  });
});

describe('a hold', () => {
  it('holds at most MAX_FACTS_PER_HOLD facts; more are refused and counted, a duplicate is not', () => {
    const facts = Array.from({ length: MAX_FACTS_PER_HOLD }, (_, i) =>
      i === 0 ? hold('pay-1', 0, 5_000) : fact('Refunded', 'pay-1', i, 1),
    );
    const full = run(facts).state;
    expect(full.holds[0]?.facts).toHaveLength(MAX_FACTS_PER_HOLD);
    const more = run(
      [fact('Refunded', 'pay-1', MIN, 1), fact('Refunded', 'pay-1', MIN, 1, { id: 'ev-2' })],
      full,
    );
    expect(more.state.refusedFacts).toBe(1);
    expect(more.state.holds[0]?.facts).toHaveLength(MAX_FACTS_PER_HOLD);
  });

  it('orders facts at the same instant by their ID, whatever order they came in', () => {
    const h = holdOf(capture('pay-1', MIN, 100), hold('pay-1', 0, 500), release('pay-1', MIN, 400));
    expect(h.facts.map((f) => f.id)).toEqual(['ev-2', 'ev-1', 'ev-3']);
    const tie = holdOf(
      fact('Captured', 'pay-2', MIN, 100, { id: 'b' }),
      fact('HoldReleased', 'pay-2', MIN, 400, { id: 'a' }),
    );
    expect(tie.facts.map((f) => f.id)).toEqual(['a', 'b']);
  });

  it('is placed by its HoldPlaced, even when a capture is dated earlier', () => {
    const h = holdOf(capture('pay-1', 0, 100), hold('pay-1', MIN, 500));
    expect(placement(h)?.type).toBe('HoldPlaced');
    expect(anchorOf(h)).toBe(at(MIN));
  });

  it('counts a fact dated exactly at the instant asked about', () => {
    const h = holdOf(hold('pay-1', 0, 500), release('pay-1', 15 * MIN, 500));
    expect(totals(h, at(15 * MIN)).open).toBe(0);
    expect(totals(h, at(15 * MIN - 1)).open).toBe(500);
  });
});

describe('which attempt a hold belongs to', () => {
  const s = (id: string, attemptIds: string[]): KnownSession => ({
    sessionId: id,
    attemptIds,
    startedAt: at(0),
    endedAt: at(10 * MIN),
    energyWh: 1_000,
  });

  it("finds an attempt's session by the session's ID, or by the session's attempt list", () => {
    const named = attemptOf({ id: 'a1', sessionId: 's1', startedMs: 0, status: 'Succeeded' });
    const listed = attemptOf({ id: 'a2', startedMs: 0, status: 'Succeeded' });
    const neither = attemptOf({ id: 'a3', startedMs: 0, status: 'Succeeded' });
    const sessions = [s('s1', []), s('s2', ['a2'])];
    expect(sessionOf(named, sessions)?.sessionId).toBe('s1');
    expect(sessionOf(listed, sessions)?.sessionId).toBe('s2');
    expect(sessionOf(neither, sessions)).toBeNull();
  });

  const tokenHold = holdOf(hold('pay-1', 0, 5_000, 'tk', 1));
  const tokenAttempt = (id: string, startedMs: number, evseId = 2): KnownAttempt =>
    attemptOf({ id, token: 'tk', evseId, startedMs, status: 'Open' });

  it('matches by token up to 10 minutes either side, and not a millisecond more', () => {
    for (const ms of [10 * MIN, -10 * MIN])
      expect(matchHold(tokenHold, [tokenAttempt('a1', ms)], [], P)?.by).toBe('token');
    for (const ms of [10 * MIN + 1, -10 * MIN - 1])
      expect(matchHold(tokenHold, [tokenAttempt('a1', ms)], [], P)).toBeNull();
  });

  it('takes the nearest attempt with the token, in any order', () => {
    const far = tokenAttempt('a-far', -8 * MIN);
    const near = tokenAttempt('a-near', MIN);
    expect(matchHold(tokenHold, [far, near], [], P)?.attempt.attemptId).toBe('a-near');
    expect(matchHold(tokenHold, [near, far], [], P)?.attempt.attemptId).toBe('a-near');
  });

  it('never matches a hold without a token to an attempt without one, by token', () => {
    const h = holdOf(hold('pay-1', 0, 5_000, null, 1));
    const other = attemptOf({ id: 'a1', evseId: 2, startedMs: 0, status: 'Open' });
    expect(matchHold(h, [other], [], P)).toBeNull();
  });

  const evseHold = holdOf(hold('pay-1', 0, 5_000, null, 1));
  const onEvse = (evseId: number, startedMs: number, decidedMs: number | null = null): KnownAttempt =>
    attemptOf({ id: 'a1', evseId, startedMs, decidedMs, status: decidedMs === null ? 'Open' : 'Failed' });

  it('by EVSE and time: an attempt active on the same EVSE when the hold was placed', () => {
    expect(matchHold(evseHold, [onEvse(1, -MIN)], [], P)?.by).toBe('evse-time');
    expect(matchHold(evseHold, [onEvse(2, -MIN)], [], P)).toBeNull();
  });

  it('by EVSE and time: an attempt starting up to 10 minutes after the hold, not later', () => {
    expect(matchHold(evseHold, [onEvse(1, 10 * MIN)], [], P)?.by).toBe('evse-time');
    expect(matchHold(evseHold, [onEvse(1, 10 * MIN + 1)], [], P)).toBeNull();
  });

  it('by EVSE and time: an attempt that ended exactly when the hold was placed, not before', () => {
    expect(matchHold(evseHold, [onEvse(1, -8 * MIN, 0)], [], P)?.by).toBe('evse-time');
    expect(matchHold(evseHold, [onEvse(1, -8 * MIN, -1)], [], P)).toBeNull();
  });
});

describe('the rules of payment-assurance/v1', () => {
  it('a zero-amount check on the same attempt is not a second hold', () => {
    const { state } = run([
      hold('pay-1', 0, 5_000, 'tk'),
      hold('pay-2', 30 * SEC, 0, 'tk'),
      attempt({
        id: 'a1',
        token: 'tk',
        startedMs: 10 * SEC,
        decidedMs: 20 * MIN,
        status: 'Succeeded',
        energyWh: 9_000,
      }),
      capture('pay-1', 21 * MIN, 3_000),
      release('pay-1', 21 * MIN, 2_000),
      FLUSH,
    ]);
    expect(state.findings).toEqual([]);
  });

  it('a succeeded attempt is never charged for as failed, even with no energy reported', () => {
    const { state } = run([
      hold('pay-1', 0, 5_000, 'tk'),
      attempt({
        id: 'a1',
        token: 'tk',
        startedMs: 10 * SEC,
        decidedMs: 5 * MIN,
        status: 'Succeeded',
        energyWh: 0,
      }),
      capture('pay-1', 6 * MIN, 1_000),
      release('pay-1', 6 * MIN, 4_000),
      FLUSH,
    ]);
    expect(state.findings).toEqual([]);
  });

  it('an over-capture partly refunded asks only for the rest', () => {
    const base = [
      hold('pay-1', 0, 5_000, 'tk'),
      attempt({
        id: 'a1',
        token: 'tk',
        startedMs: 10 * SEC,
        decidedMs: 30 * MIN,
        status: 'Succeeded',
        energyWh: 30_000,
      }),
      capture('pay-1', 31 * MIN, 6_500),
      refund('pay-1', 32 * MIN, 1_000),
      FLUSH,
    ];
    const { state } = run(base);
    expect(state.findings.map((f) => [f.kind, f.status, f.recommendation])).toEqual([
      ['CaptureExceedsHold', 'Open', { refund: 500, release: 0 }],
    ]);
    const after = run([refund('pay-1', 40 * MIN, 500), FLUSH], state).state;
    expect(after.findings.map((f) => [f.kind, f.status, f.recommendation])).toEqual([
      ['CaptureExceedsHold', 'Resolved', { refund: 0, release: 0 }],
    ]);
  });

  it('a finding names the attempt it matched, the policy that decided it and its evidence', () => {
    const { state } = run([
      hold('pay-1', 0, 5_000, 'tk', 2),
      attempt({
        id: 'a1',
        token: 'tk',
        evseId: 2,
        startedMs: 10 * SEC,
        decidedMs: 4 * MIN,
        status: 'Failed',
        reason: 'NoEnergyDelivered',
      }),
      capture('pay-1', 5 * MIN, 5_000),
      FLUSH,
    ]);
    expect(state.findings).toEqual([
      {
        paymentRef: 'pay-1',
        kind: 'ChargedForFailedAttempt',
        status: 'Open',
        currency: 'GBP',
        hold: { authorised: 5_000, captured: 5_000, released: 0, refunded: 0, open: 0 },
        recommendation: { refund: 5_000, release: 0 },
        attempt: {
          attemptId: 'a1',
          matchedBy: 'token',
          status: 'Failed',
          failureReason: 'NoEnergyDelivered',
          energyWh: 0,
          evseId: 2,
          decidedAt: at(4 * MIN),
        },
        placedAt: at(0),
        deadline: at(19 * MIN),
        policyVersion: 'payment-assurance/v1',
        revision: 1,
        evidence: { paymentEventIds: ['ev-1', 'ev-2'], chargerEventSeqs: [1, 2] },
      },
    ]);
  });

  it('an unmatched hold names no attempt and no charger events', () => {
    const { state } = run([hold('pay-1', 0, 5_000, null, 7), tick(2 * 60 * MIN)]);
    const [f] = state.findings;
    expect(f?.attempt).toEqual({
      attemptId: null,
      matchedBy: 'none',
      status: null,
      failureReason: null,
      energyWh: null,
      evseId: null,
      decidedAt: null,
    });
    expect(f?.evidence).toEqual({ paymentEventIds: ['ev-1'], chargerEventSeqs: [] });
  });

  it('a withdrawn finding asks for nothing, and says what it replaced', () => {
    const raised = run([hold('pay-1', 0, 5_000, null, 7), tick(2 * 60 * MIN)]);
    const late = run([release('pay-1', 30 * MIN, 5_000)], raised.state);
    expect(late.events.map((e) => e.type)).toEqual(['PaymentFindingRevised']);
    const revised = late.events[0] as Extract<
      (typeof late.events)[number],
      { type: 'PaymentFindingRevised' }
    >;
    expect(revised.finding.status).toBe('Withdrawn');
    expect(revised.finding.recommendation).toEqual({ refund: 0, release: 0 });
    expect(revised.previous).toEqual({ kind: 'StaleHold', status: 'Open', revision: 1 });
  });

  it('a fact in another currency changes no money, but joins the evidence as a revision', () => {
    const raised = run([hold('pay-1', 0, 5_000, null, 7), tick(2 * 60 * MIN)]);
    const other = run(
      [fact('HoldReleased', 'pay-1', 30 * MIN, 100, { currency: 'EUR' as Currency })],
      raised.state,
    );
    const [f] = other.state.findings;
    expect(other.events.map((e) => e.type)).toEqual(['PaymentFindingRevised']);
    expect(f?.revision).toBe(2);
    expect(f?.hold.released).toBe(0);
    expect(f?.evidence.paymentEventIds).toEqual(['ev-1', 'ev-2']);
  });
});

describe('comparing answers', () => {
  it('ignores the order of keys, as a stored answer read back from Postgres has them', () => {
    const a = { x: 1, y: { p: [1, 2], q: null } };
    const b = { y: { q: null, p: [1, 2] }, x: 1 };
    expect(sameAnswer(a as never, b as never)).toBe(true);
  });

  it('but not the order of a list, or its values', () => {
    expect(sameAnswer({ p: [1, 2] } as never, { p: [2, 1] } as never)).toBe(false);
    expect(sameAnswer({ p: [1, 2] } as never, { p: [12] } as never)).toBe(false);
    expect(sameAnswer({ q: null } as never, { q: {} } as never)).toBe(false);
    expect(sameAnswer({ q: { r: 1 } } as never, { q: { r: 2 } } as never)).toBe(false);
  });
});
