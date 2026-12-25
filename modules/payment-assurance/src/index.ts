/** Public API of the payment-assurance bounded context (core domain): who pays. */

export {
  createPaymentAttemptsHandler,
  createPaymentEventsHandler,
  createPaymentSessionsHandler,
} from './adapters/inbound/batch-handlers.ts';
export { toAttemptInput, toPaymentInput, toSessionInput } from './adapters/inbound/mappers.ts';
export {
  findingId,
  findingSnapshot,
  type OutboundMessage,
  toIntegrationEvents,
} from './adapters/outbound/contract-mapper.ts';
export { InMemoryPaymentsStore } from './adapters/outbound/in-memory-payments-store.ts';
export { PAYMENTS_MIGRATIONS, PAYMENTS_SCHEMA } from './adapters/outbound/postgres/migrations.ts';
export { PostgresPaymentsStore } from './adapters/outbound/postgres/postgres-payments-store.ts';
export {
  type Assured,
  type AssurePayments,
  assurePayments,
  flushAllPayments,
  tickQuietStations,
} from './application/commands/assure-payments.ts';
export type {
  FindingCount,
  FindingFilter,
  FindingsReadModel,
  FindingView,
} from './application/ports/findings-read-model.ts';
export type {
  ConcurrencyConflict,
  PaymentsTransaction,
  PaymentsUnitOfWork,
  QuietStation,
} from './application/ports/payments-store.ts';
export {
  type PaymentQueries,
  type PaymentSummary,
  paymentQueries,
  summariseFindingCounts,
  summariseFindings,
} from './application/queries/payment-summary.ts';
export type { KnownAttempt, KnownSession, PaymentFact, PaymentFactType } from './domain/facts.ts';
export {
  type Answer,
  answerOf,
  type Finding,
  type FindingKind,
  type FindingStatus,
} from './domain/findings.ts';
export { type HoldTotals, totals } from './domain/hold.ts';
export { Currency } from './domain/money.ts';
export { PAYMENT_POLICY_V1, type PaymentPolicy } from './domain/policy.ts';
export {
  applyInputs,
  emptyStationPayments,
  type NumberedEvent,
  type PaymentInput,
  type StationPayments,
} from './domain/station-payments.ts';
