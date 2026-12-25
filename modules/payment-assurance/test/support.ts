import { ChargerId, type Instant, unwrap } from '@csp/shared-kernel';
import type { KnownAttempt, KnownSession, PaymentFact, PaymentFactType } from '../src/domain/facts.ts';
import type { Currency } from '../src/domain/money.ts';
import { PAYMENT_POLICY_V1 } from '../src/domain/policy.ts';
import {
  applyInputs,
  emptyStationPayments,
  type NumberedEvent,
  type PaymentInput,
  type StationPayments,
} from '../src/domain/station-payments.ts';

export const T0 = Date.parse('2026-03-02T08:00:00.000Z');
export const SEC = 1_000;
export const MIN = 60_000;
export const at = (ms: number) => (T0 + ms) as Instant;
export const CP = unwrap(ChargerId('CP-1'));
export const GBP = 'GBP' as Currency;
export const P = PAYMENT_POLICY_V1;

let ids = 0;
/** Fact IDs in the order a test builds them, like a provider's event stream. */
export const resetIds = () => {
  ids = 0;
};

export const fact = (
  type: PaymentFactType,
  paymentRef: string,
  ms: number,
  amountMinor: number,
  extra: Partial<Pick<PaymentFact, 'evseId' | 'tokenHash' | 'currency' | 'id'>> = {},
): PaymentInput => ({
  kind: 'Payment',
  fact: {
    id: extra.id ?? `ev-${++ids}`,
    type,
    paymentRef,
    at: at(ms),
    amountMinor,
    currency: extra.currency ?? GBP,
    evseId: type === 'HoldPlaced' ? (extra.evseId ?? 1) : null,
    tokenHash: type === 'HoldPlaced' ? (extra.tokenHash ?? null) : null,
  },
});

export const hold = (ref: string, ms: number, amount: number, token: string | null = null, evseId = 1) =>
  fact('HoldPlaced', ref, ms, amount, { tokenHash: token, evseId });
export const capture = (ref: string, ms: number, amount: number) => fact('Captured', ref, ms, amount);
export const release = (ref: string, ms: number, amount: number) => fact('HoldReleased', ref, ms, amount);
export const refund = (ref: string, ms: number, amount: number) => fact('Refunded', ref, ms, amount);
export const increase = (ref: string, ms: number, amount: number) => fact('HoldIncreased', ref, ms, amount);

let attemptSeq = 0;
let sessionSeq = 0;
export const resetSeqs = () => {
  attemptSeq = 0;
  sessionSeq = 0;
};

type AttemptShape = {
  readonly id: string;
  readonly evseId?: number;
  readonly token?: string | null;
  readonly sessionId?: string | null;
  readonly startedMs: number;
  readonly decidedMs?: number | null;
  readonly status: KnownAttempt['status'];
  readonly reason?: string | null;
  readonly energyWh?: number;
};

export const attemptOf = (a: AttemptShape): KnownAttempt => ({
  attemptId: a.id,
  evseId: a.evseId ?? 1,
  tokenHash: a.token ?? null,
  sessionId: a.sessionId ?? null,
  startedAt: at(a.startedMs),
  decidedAt: a.decidedMs === undefined || a.decidedMs === null ? null : at(a.decidedMs),
  status: a.status,
  failureReason: a.reason ?? null,
  energyWh: a.energyWh ?? 0,
  evidence: [1, 2],
});

/** An attempts.v1 snapshot, dated at its decision (or its start while open). */
export const attempt = (a: AttemptShape): PaymentInput => ({
  kind: 'Attempt',
  seq: ++attemptSeq,
  at: at(a.decidedMs ?? a.startedMs),
  attempt: attemptOf(a),
});

export const sessionOf = (
  id: string,
  attemptId: string,
  startedMs: number,
  endedMs: number | null,
  energyWh: number,
): KnownSession => ({
  sessionId: id,
  attemptIds: [attemptId],
  startedAt: at(startedMs),
  endedAt: endedMs === null ? null : at(endedMs),
  energyWh,
});

export const session = (
  id: string,
  attemptId: string,
  startedMs: number,
  endedMs: number | null,
  energyWh: number,
): PaymentInput => ({
  kind: 'Session',
  seq: ++sessionSeq,
  at: at(endedMs ?? startedMs),
  session: sessionOf(id, attemptId, startedMs, endedMs, energyWh),
});

export const tick = (ms: number): PaymentInput => ({ kind: 'Tick', at: at(ms) });
export const FLUSH: PaymentInput = { kind: 'Flush' };

/** Applies inputs one batch each, collecting every event. */
export const run = (inputs: readonly PaymentInput[], from: StationPayments = emptyStationPayments(CP)) => {
  let state = from;
  const events: NumberedEvent[] = [];
  for (const i of inputs) {
    const r = applyInputs(state, [i], P);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
};

/** The findings in a state, by payment reference, without revisions: what two runs must agree on. */
export const answers = (s: StationPayments) =>
  Object.fromEntries(
    s.findings
      .filter((f) => f.status !== 'Withdrawn')
      .map((f) => {
        const { revision: _, ...answer } = f;
        return [f.paymentRef, answer];
      }),
  );
