import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PaymentFactType } from '../../src/domain/facts.ts';
import { addFact, type Hold, newHold, totals } from '../../src/domain/hold.ts';
import { applyInputs, emptyStationPayments, type PaymentInput } from '../../src/domain/station-payments.ts';
import { answers, at, attemptOf, CP, GBP, MIN, P, SEC, sessionOf } from '../support.ts';

const FACT_TYPES: readonly PaymentFactType[] = [
  'HoldPlaced',
  'HoldIncreased',
  'Captured',
  'HoldReleased',
  'Refunded',
];

describe('conservation', () => {
  const factArb = fc.record({
    type: fc.constantFrom(...FACT_TYPES),
    ms: fc.integer({ min: 0, max: 60 * MIN }),
    amount: fc.integer({ min: 0, max: 100_000 }),
    eur: fc.boolean(),
  });

  it('authorised + overrun = captured + released + open, at every instant, for any facts', async () => {
    await fc.assert(
      fc.property(
        fc.array(factArb, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: -MIN, max: 70 * MIN }),
        (facts, asOf) => {
          let h: Hold | null = null;
          facts.forEach((f, i) => {
            const fact = {
              id: `e${i}`,
              type: f.type,
              paymentRef: 'p',
              at: at(f.ms),
              amountMinor: f.amount,
              currency: f.eur ? ('EUR' as typeof GBP) : GBP,
              evseId: null,
              tokenHash: null,
            };
            h = h === null ? newHold(fact) : (addFact(h, fact) ?? h);
          });
          const hold = h as unknown as Hold;
          for (const t of [totals(hold), totals(hold, at(asOf))]) {
            expect(t.authorised + t.overrun).toBe(t.captured + t.released + t.open);
            expect(t.open).toBeGreaterThanOrEqual(0);
            expect(t.excess).toBeLessThanOrEqual(t.overrun);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

/** What a generated driver does with their card (spec §7 and the simulated faults). */
const PAY = [
  'none',
  'clean',
  'stale',
  'captureOnNothing',
  'overCapture',
  'double',
  'lateRelease',
  'refunded',
] as const;
type Pay = (typeof PAY)[number];

const driverArb = fc.record({
  gapMs: fc.integer({ min: 2 * MIN, max: 90 * MIN }),
  evseId: fc.integer({ min: 1, max: 2 }),
  outcome: fc.constantFrom('success', 'failedNothing', 'failedPartial', 'failedNoSession'),
  minutes: fc.integer({ min: 3, max: 50 }),
  pay: fc.constantFrom(...PAY),
  increase: fc.boolean(),
});
type Driver = typeof driverArb extends fc.Arbitrary<infer D> ? D : never;

type Streams = { attempts: PaymentInput[]; sessions: PaymentInput[]; payments: PaymentInput[] };

/** One station's three input streams, in the order each topic would carry them. */
const build = (drivers: readonly Driver[]): Streams => {
  const s: Streams = { attempts: [], sessions: [], payments: [] };
  let t = 0;
  let aSeq = 0;
  let sSeq = 0;
  let e = 0;
  const pay = (
    type: PaymentFactType,
    ref: string,
    ms: number,
    amount: number,
    token: string | null = null,
    evseId: number | null = null,
  ) =>
    s.payments.push({
      kind: 'Payment',
      fact: {
        id: `e${++e}`,
        type,
        paymentRef: ref,
        at: at(ms),
        amountMinor: amount,
        currency: GBP,
        evseId,
        tokenHash: token,
      },
    });
  drivers.forEach((d, i) => {
    t += d.gapMs;
    const id = `a${i}`;
    const sid = `s${i}`;
    const token = `tk_${i}`;
    const hasSession = d.outcome !== 'failedNoSession';
    const end = t + d.minutes * MIN;
    const energy = d.outcome === 'success' ? d.minutes * 600 : d.outcome === 'failedPartial' ? 100 : 0;
    const decided = d.outcome === 'success' ? t + 2 * MIN : hasSession ? end : t + 2 * MIN;
    const status = d.outcome === 'success' ? 'Succeeded' : 'Failed';
    const shape = { id, evseId: d.evseId, token, sessionId: hasSession ? sid : null, startedMs: t };
    s.attempts.push({
      kind: 'Attempt',
      seq: ++aSeq,
      at: at(t),
      attempt: attemptOf({ ...shape, status: 'Open' }),
    });
    s.attempts.push({
      kind: 'Attempt',
      seq: ++aSeq,
      at: at(decided),
      attempt: attemptOf({
        ...shape,
        decidedMs: decided,
        status,
        reason: status === 'Failed' ? 'X' : null,
        energyWh: d.outcome === 'success' ? 400 : energy,
      }),
    });
    if (hasSession) {
      s.sessions.push({
        kind: 'Session',
        seq: ++sSeq,
        at: at(t + 20 * SEC),
        session: sessionOf(sid, id, t + 20 * SEC, null, 0),
      });
      s.sessions.push({
        kind: 'Session',
        seq: ++sSeq,
        at: at(end),
        session: sessionOf(sid, id, t + 20 * SEC, end, energy),
      });
    }
    if (d.pay === 'none') return;
    const ref = `p${i}`;
    const stop = hasSession ? end : decided;
    const hold = 5_000;
    pay('HoldPlaced', ref, t - 30 * SEC, hold, token, d.evseId);
    const auth = hold + (d.increase ? 2_000 : 0);
    if (d.increase) pay('HoldIncreased', ref, t + MIN, 2_000);
    const cost = energy === 0 ? 0 : Math.min(auth, Math.max(1, Math.round(energy / 10)));
    const settle = stop + MIN;
    switch (d.pay) {
      case 'clean':
        if (cost > 0) pay('Captured', ref, settle, cost);
        pay('HoldReleased', ref, settle, auth - cost);
        return;
      case 'stale':
        if (cost > 0) pay('Captured', ref, settle, cost);
        return;
      case 'captureOnNothing':
        pay('Captured', ref, settle, auth);
        return;
      case 'overCapture':
        pay('Captured', ref, settle, auth + 1_500);
        return;
      case 'double':
        pay('HoldPlaced', `${ref}x`, t + 10 * SEC, hold, null, d.evseId);
        if (cost > 0) pay('Captured', ref, settle, cost);
        pay('HoldReleased', ref, settle, auth - cost);
        return;
      case 'lateRelease':
        if (cost > 0) pay('Captured', ref, settle, cost);
        pay('HoldReleased', ref, stop + 3 * 60 * MIN, auth - cost);
        return;
      case 'refunded':
        pay('Captured', ref, settle, auth);
        pay('Refunded', ref, settle + 30 * MIN, auth);
        return;
    }
  });
  // A topic carries events in the order its producer emitted them, which is event time: number
  // them that way, as charging-sessions would.
  const renumber = (xs: PaymentInput[]) =>
    xs
      .map((x, i) => ({ x, i }))
      .sort(
        (p, q) =>
          (p.x.kind === 'Payment' || q.x.kind === 'Payment'
            ? 0
            : (p.x as { at: number }).at - (q.x as { at: number }).at) || p.i - q.i,
      )
      .map(({ x }, i) => ({ ...x, seq: i + 1 }) as PaymentInput);
  s.attempts = renumber(s.attempts);
  s.sessions = renumber(s.sessions);
  return s;
};

const finish = (inputs: readonly PaymentInput[], batches: readonly number[] = []) => {
  let state = emptyStationPayments(CP);
  let i = 0;
  let b = 0;
  while (i < inputs.length) {
    const size = Math.max(1, batches[b++ % Math.max(1, batches.length)] ?? inputs.length);
    state = applyInputs(state, inputs.slice(i, i + size), P).state;
    i += size;
  }
  return applyInputs(state, [{ kind: 'Flush' }], P).state;
};

/** The inputs in the order a well-behaved world would deliver them: by time, attempts first. */
const canonical = (s: Streams): PaymentInput[] => {
  const time = (x: PaymentInput) =>
    x.kind === 'Payment' ? x.fact.at : x.kind === 'Attempt' || x.kind === 'Session' ? x.at : 0;
  return [...s.attempts, ...s.sessions, ...s.payments].sort((x, y) => time(x) - time(y));
};

/** Merges the three topics at random, keeping each topic's own order, then shuffles and duplicates the payments. */
const interleavingArb = (s: Streams) =>
  fc
    .record({
      picks: fc.array(fc.integer({ min: 0, max: 2 }), {
        minLength: s.attempts.length + s.sessions.length + s.payments.length,
        maxLength: s.attempts.length + s.sessions.length + s.payments.length,
      }),
      paymentOrder: fc.shuffledSubarray(s.payments, {
        minLength: s.payments.length,
        maxLength: s.payments.length,
      }),
      dups: fc.array(fc.integer({ min: 0, max: Math.max(0, s.payments.length - 1) }), { maxLength: 6 }),
      batches: fc.array(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 5 }),
    })
    .map(({ picks, paymentOrder, dups, batches }) => {
      const payments = [...paymentOrder, ...dups.flatMap((d) => (s.payments[d] ? [s.payments[d]] : []))];
      const queues = [[...s.attempts], [...s.sessions], payments];
      const merged: PaymentInput[] = [];
      for (const p of picks) {
        const q = queues[p]?.length ? queues[p] : queues.find((x) => x.length > 0);
        const next = q?.shift();
        if (next) merged.push(next);
      }
      for (const q of queues) merged.push(...q);
      return { merged, batches };
    });

describe('order, duplicates and batching change no answer', () => {
  it('the final findings are the same in every interleaving, with webhooks duplicated and reordered', async () => {
    await fc.assert(
      fc.property(
        fc.array(driverArb, { minLength: 1, maxLength: 6 }).chain((drivers) => {
          const streams = build(drivers);
          return fc.tuple(fc.constant(streams), interleavingArb(streams));
        }),
        ([streams, { merged, batches }]) => {
          const expected = answers(finish(canonical(streams)));
          expect(answers(finish(merged, batches))).toEqual(expected);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('every injected fault is found with its kind, and no clean hold has a finding', async () => {
    await fc.assert(
      fc.property(fc.array(driverArb, { minLength: 1, maxLength: 6 }), (drivers) => {
        const found = answers(finish(canonical(build(drivers))));
        drivers.forEach((d, i) => {
          const ref = `p${i}`;
          const nothing = d.outcome === 'failedNothing' || d.outcome === 'failedNoSession';
          const want: Partial<Record<Pay, string | null>> = {
            none: null,
            clean: null,
            stale: 'StaleHold',
            captureOnNothing: nothing ? 'ChargedForFailedAttempt' : 'CaptureExceedsHold',
            overCapture: nothing ? 'ChargedForFailedAttempt' : 'CaptureExceedsHold',
            double: null,
            lateRelease: 'StaleHold',
            refunded: nothing ? 'ChargedForFailedAttempt' : d.increase ? null : null,
          };
          const kind = found[ref]?.kind ?? null;
          if (d.pay === 'captureOnNothing' && !nothing) {
            // Capturing the whole hold for real energy is a sale, not a finding.
            expect(kind).toBeNull();
          } else if (d.pay === 'refunded' && !nothing) {
            expect(kind).toBeNull();
          } else {
            expect(kind).toBe(want[d.pay] ?? null);
          }
          if (d.pay === 'double') expect(found[`${ref}x`]?.kind).toBe('DoubleHold');
          else expect(found[`${ref}x`]).toBeUndefined();
          if (d.pay === 'refunded' && nothing) expect(found[ref]?.status).toBe('Resolved');
          if (d.pay === 'lateRelease') expect(found[ref]?.status).toBe('Resolved');
        });
      }),
      { numRuns: 300 },
    );
  });

  it('recommendations never ask for more than is there, and Open means money still to move', async () => {
    await fc.assert(
      fc.property(fc.array(driverArb, { minLength: 1, maxLength: 6 }), (drivers) => {
        for (const f of finish(canonical(build(drivers))).findings) {
          const { refund, release } = f.recommendation;
          expect(refund).toBeGreaterThanOrEqual(0);
          expect(release).toBeGreaterThanOrEqual(0);
          expect(refund).toBeLessThanOrEqual(f.hold.captured);
          expect(release).toBeLessThanOrEqual(f.hold.open);
          if (f.status !== 'Withdrawn') expect(f.status === 'Open').toBe(refund + release > 0);
          expect(f.evidence.paymentEventIds.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 200 },
    );
  });
});
