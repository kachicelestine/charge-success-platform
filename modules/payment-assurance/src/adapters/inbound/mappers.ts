import type { AttemptEventV1, PaymentEventV1, SessionEventV1 } from '@csp/event-contracts';
import { Instant } from '@csp/shared-kernel';
import type { KnownAttempt, KnownSession, PaymentFact } from '../../domain/facts.ts';
import { Currency, minorUnits } from '../../domain/money.ts';
import type { PaymentInput } from '../../domain/station-payments.ts';

export type Mapped =
  | { readonly kind: 'Input'; readonly input: PaymentInput }
  | { readonly kind: 'Invalid'; readonly reason: string };

const invalid = (reason: string): Mapped => ({ kind: 'Invalid', reason });

/**
 * `payment-events.v1` → a payment fact. The anti-corruption step: an amount must be a whole number
 * of minor units from 0 to `MAX_AMOUNT_MINOR`, and a currency three capital letters.
 */
export const toPaymentInput = (e: PaymentEventV1): Mapped => {
  const at = Instant.parse(e.occurredAt);
  if (!at.ok) return invalid('UnparseableTime');
  const amount = minorUnits(e.amountMinor);
  if (!amount.ok) return invalid('AmountNotMinorUnits');
  const currency = Currency(e.currency);
  if (!currency.ok) return invalid('InvalidCurrencyCode');
  if (e.paymentRef.length === 0 || e.id.length === 0) return invalid('EmptyReference');
  const placed = e.type === 'HoldPlaced';
  const fact: PaymentFact = {
    id: e.id,
    type: e.type,
    paymentRef: e.paymentRef,
    at: at.value,
    amountMinor: amount.value,
    currency: currency.value,
    evseId: placed ? e.evseId : null,
    tokenHash: placed ? e.tokenHash : null,
  };
  return { kind: 'Input', input: { kind: 'Payment', fact } };
};

/** `attempts.v1` → the attempt's latest snapshot. Every event type carries the full snapshot. */
export const toAttemptInput = (e: AttemptEventV1): Mapped => {
  const at = Instant.parse(e.occurredAt);
  const a = e.attempt;
  const startedAt = Instant.parse(a.startedAt);
  const decidedAt = a.decidedAt === null ? null : Instant.parse(a.decidedAt);
  if (!at.ok || !startedAt.ok || (decidedAt !== null && !decidedAt.ok)) return invalid('UnparseableTime');
  if (a.status !== 'Open' && decidedAt === null) return invalid('DecidedWithoutDecidedAt');
  const attempt: KnownAttempt = {
    attemptId: a.attemptId,
    evseId: a.evseId,
    tokenHash: a.tokenHash,
    sessionId: a.sessionId,
    startedAt: startedAt.value,
    // Both are charger times; a clock that steps back can reverse them. The later is the decision.
    decidedAt: decidedAt === null ? null : (Math.max(decidedAt.value, startedAt.value) as Instant),
    status: a.status,
    failureReason: a.failureReason,
    energyWh: a.energyWh,
    evidence: a.evidence.chargerEventSeqs,
  };
  return { kind: 'Input', input: { kind: 'Attempt', seq: e.seq, at: at.value, attempt } };
};

/** `sessions.v1` → the session's latest snapshot: when delivery ended and how much it delivered. */
export const toSessionInput = (e: SessionEventV1): Mapped => {
  const at = Instant.parse(e.occurredAt);
  const x = e.session;
  const startedAt = Instant.parse(x.startedAt);
  const endedAt = x.endedAt === null ? null : Instant.parse(x.endedAt);
  if (!at.ok || !startedAt.ok || (endedAt !== null && !endedAt.ok)) return invalid('UnparseableTime');
  const session: KnownSession = {
    sessionId: x.sessionId,
    attemptIds: x.attemptIds,
    startedAt: startedAt.value,
    endedAt: endedAt === null ? null : (Math.max(endedAt.value, startedAt.value) as Instant),
    energyWh: x.energyWh,
  };
  return { kind: 'Input', input: { kind: 'Session', seq: e.seq, at: at.value, session } };
};
