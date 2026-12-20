import type {
  AttemptEventV1,
  AttemptSnapshotV1,
  SessionEventV1,
  SessionSnapshotV1,
} from '@csp/event-contracts';
import { type ChargerId, Instant } from '@csp/shared-kernel';
import type { AttemptView } from '../../application/ports/charging-read-model.ts';
import type { Attempt } from '../../domain/attempt.ts';
import type { Session } from '../../domain/session.ts';
import type { NumberedEvent } from '../../domain/station-activity.ts';

const iso = (t: Instant | null): string | null => (t === null ? null : Instant.toIso(t));

export const attemptSnapshot = (
  chargerId: ChargerId,
  a: Attempt,
  policyVersion: string,
): AttemptSnapshotV1 => ({
  attemptId: a.id,
  chargerId,
  evseId: a.evseId,
  connectorId: a.connectorId,
  startedAt: Instant.toIso(a.startedAt),
  trigger: a.trigger,
  first: a.first,
  policyVersion: a.status === 'Open' ? policyVersion : a.policyVersion,
  tokenHash: a.tokenHash,
  sessionId: a.sessionId,
  status: a.status,
  decidedAt: a.status === 'Open' ? null : iso(a.decidedAt),
  failureReason: a.status === 'Failed' ? a.failureReason : null,
  energyWh: a.energyWh,
  chargingDurationMs: a.status === 'Open' ? 0 : a.chargingDurationMs,
  evidence: { chargerEventSeqs: [...a.evidence] },
});

export const sessionSnapshot = (chargerId: ChargerId, s: Session): SessionSnapshotV1 => ({
  sessionId: s.id,
  chargerId,
  evseId: s.evseId,
  connectorId: s.connectorId,
  transactionRef: s.transactionRef,
  attemptIds: [...s.attemptIds],
  startedAt: Instant.toIso(s.startedAt),
  endedAt: s.status === 'Ended' ? Instant.toIso(s.endedAt) : null,
  energyWh: s.energyWh,
  endReason: s.status === 'Ended' ? s.endReason : null,
});

export type OutboundMessage =
  | { readonly topic: 'attempts.v1'; readonly key: string; readonly value: AttemptEventV1 }
  | { readonly topic: 'sessions.v1'; readonly key: string; readonly value: SessionEventV1 };

/** Domain events → integration events. Internal refactors never reach consumers through here. */
export const toIntegrationEvents = (
  chargerId: ChargerId,
  events: readonly NumberedEvent[],
  policyVersion: string,
): OutboundMessage[] =>
  events.map((e): OutboundMessage => {
    const envelope = {
      id: `${chargerId}:out:${e.seq}`,
      chargerId,
      seq: e.seq,
      occurredAt: Instant.toIso(e.at),
    };
    switch (e.type) {
      case 'AttemptStarted':
      case 'AttemptSucceeded':
      case 'AttemptFailed':
        return {
          topic: 'attempts.v1',
          key: chargerId,
          value: { ...envelope, type: e.type, attempt: attemptSnapshot(chargerId, e.attempt, policyVersion) },
        };
      case 'SessionStarted':
      case 'SessionEnded':
        return {
          topic: 'sessions.v1',
          key: chargerId,
          value: { ...envelope, type: e.type, session: sessionSnapshot(chargerId, e.session) },
        };
      default:
        return unreachable(e);
    }
  });

/** Compile-time exhaustiveness: adding a domain event without a mapping fails the typecheck. */
const unreachable = (e: never): never => {
  throw new Error(`unmapped domain event: ${JSON.stringify(e)}`);
};

export const toAttemptView = (s: AttemptSnapshotV1): AttemptView => ({
  attemptId: s.attemptId,
  chargerId: s.chargerId,
  evseId: s.evseId,
  connectorId: s.connectorId,
  startedAt: s.startedAt,
  trigger: s.trigger,
  first: s.first,
  status: s.status,
  decidedAt: s.decidedAt,
  failureReason: s.failureReason,
  energyWh: s.energyWh,
  chargingDurationMs: s.chargingDurationMs,
  sessionId: s.sessionId,
  policyVersion: s.policyVersion,
  evidence: s.evidence.chargerEventSeqs,
});
