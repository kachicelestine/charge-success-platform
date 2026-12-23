import type { FailureEventV1, FailureSnapshotV1 } from '@csp/event-contracts';
import { type ChargerId, Instant } from '@csp/shared-kernel';
import type { FailureView } from '../../application/ports/diagnosis-read-model.ts';
import type { FailureCase, NumberedEvent } from '../../domain/station-diagnosis.ts';

export type OutboundMessage = {
  readonly topic: 'failures.v1';
  readonly key: string;
  readonly value: FailureEventV1;
};

export const failureSnapshot = (chargerId: ChargerId, c: FailureCase): FailureSnapshotV1 => ({
  attemptId: c.attempt.attemptId,
  chargerId,
  evseId: c.attempt.evseId,
  failureReason: c.attempt.failureReason,
  startedAt: Instant.toIso(c.attempt.startedAt),
  decidedAt: Instant.toIso(c.attempt.decidedAt),
  domain: c.attribution.domain,
  unknownReason: c.attribution.unknownReason,
  confidence: c.attribution.confidence,
  mrec: { code: c.attribution.mrec.code, unmappedReason: c.attribution.mrec.unmappedReason },
  rule: c.attribution.rule,
  nextAction: c.attribution.nextAction,
  policyVersion: c.policyVersion,
  revision: c.revision,
  evidence: { chargerEventSeqs: [...c.evidence] },
});

/** Domain events → integration events. Internal refactors never reach consumers through here. */
export const toIntegrationEvents = (
  chargerId: ChargerId,
  events: readonly NumberedEvent[],
): OutboundMessage[] =>
  events.map((e): OutboundMessage => {
    const envelope = {
      id: `${chargerId}:f:${e.seq}`,
      chargerId,
      seq: e.seq,
      occurredAt: Instant.toIso(e.at),
    };
    const failure = failureSnapshot(chargerId, e.failure);
    return {
      topic: 'failures.v1',
      key: chargerId,
      value:
        e.type === 'FailureClassified'
          ? { ...envelope, type: e.type, failure }
          : { ...envelope, type: e.type, failure, previous: { ...e.previous } },
    };
  });

export const toFailureView = (s: FailureSnapshotV1): FailureView => ({
  attemptId: s.attemptId,
  chargerId: s.chargerId,
  evseId: s.evseId,
  failureReason: s.failureReason,
  startedAt: s.startedAt,
  decidedAt: s.decidedAt,
  domain: s.domain,
  unknownReason: s.unknownReason,
  confidence: s.confidence,
  mrecCode: s.mrec.code,
  mrecUnmappedReason: s.mrec.unmappedReason,
  rule: s.rule,
  nextAction: s.nextAction,
  policyVersion: s.policyVersion,
  revision: s.revision,
  evidence: s.evidence.chargerEventSeqs,
});
