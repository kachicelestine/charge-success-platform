import type { PaymentFindingEventV1, PaymentFindingV1 } from '@csp/event-contracts';
import { type ChargerId, Instant } from '@csp/shared-kernel';
import type { Finding } from '../../domain/findings.ts';
import type { NumberedEvent } from '../../domain/station-payments.ts';

export type OutboundMessage = {
  readonly topic: 'payment-findings.v1';
  readonly key: string;
  readonly value: PaymentFindingEventV1;
};

/**
 * One finding per hold: `${chargerId}/${paymentRef}`. A charger ID never holds a `/` (OCPP 2.0.1
 * identity), so the first one splits the pair and no two holds share an ID.
 */
export const findingId = (chargerId: ChargerId, paymentRef: string): string => `${chargerId}/${paymentRef}`;

export const findingSnapshot = (chargerId: ChargerId, f: Finding): PaymentFindingV1 => ({
  findingId: findingId(chargerId, f.paymentRef),
  chargerId,
  paymentRef: f.paymentRef,
  kind: f.kind,
  status: f.status,
  currency: f.currency,
  hold: {
    authorisedMinor: f.hold.authorised,
    capturedMinor: f.hold.captured,
    releasedMinor: f.hold.released,
    refundedMinor: f.hold.refunded,
    openMinor: f.hold.open,
  },
  recommendation: { refundMinor: f.recommendation.refund, releaseMinor: f.recommendation.release },
  attempt: {
    attemptId: f.attempt.attemptId,
    matchedBy: f.attempt.matchedBy,
    status: f.attempt.status,
    failureReason: f.attempt.failureReason,
    energyWh: f.attempt.energyWh,
    evseId: f.attempt.evseId,
    decidedAt: f.attempt.decidedAt === null ? null : Instant.toIso(f.attempt.decidedAt),
  },
  placedAt: Instant.toIso(f.placedAt),
  deadline: Instant.toIso(f.deadline),
  policyVersion: f.policyVersion,
  revision: f.revision,
  evidence: {
    paymentEventIds: [...f.evidence.paymentEventIds],
    chargerEventSeqs: [...f.evidence.chargerEventSeqs],
  },
});

/** Domain events → integration events. Internal refactors never reach consumers through here. */
export const toIntegrationEvents = (
  chargerId: ChargerId,
  events: readonly NumberedEvent[],
): OutboundMessage[] =>
  events.map((e): OutboundMessage => {
    const envelope = {
      id: `${chargerId}:p:${e.seq}`,
      chargerId,
      seq: e.seq,
      occurredAt: Instant.toIso(e.at),
    };
    const finding = findingSnapshot(chargerId, e.finding);
    return {
      topic: 'payment-findings.v1',
      key: chargerId,
      value:
        e.type === 'PaymentFindingRaised'
          ? { ...envelope, type: e.type, finding }
          : { ...envelope, type: e.type, finding, previous: { ...e.previous } },
    };
  });
