import type { SessionPowerV1, SignalEventV1 } from '@csp/event-contracts';
import { type ChargerId, Instant } from '@csp/shared-kernel';
import type { SessionPowerView } from '../../application/ports/power-read-model.ts';
import type { PowerEvent, SessionPower } from '../../domain/station-power.ts';

export type OutboundSignal = {
  readonly topic: 'signals.v1';
  readonly key: string;
  readonly value: SignalEventV1;
};

const iso = (t: number | null): string | null => (t === null ? null : Instant.toIso(t as Instant));

export const sessionPowerV1 = (s: SessionPower): SessionPowerV1 => ({
  transactionRef: s.transactionRef,
  evseId: s.evseId,
  startedAt: iso(s.startedAt),
  endedAt: Instant.toIso(s.endedAt),
  supply: s.supply,
  lowestOfferedW: s.lowestOfferedW,
  meanOfferedW: s.meanOfferedW,
  meanDrawnW: s.meanDrawnW,
  referenceW: s.referenceW,
  chain: s.chain,
  evidence: { chargerEventSeqs: [...s.evidence] },
  sourceSeq: s.sourceSeq,
  policyVersion: s.policyVersion,
});

/** Domain events → integration events. Internal refactors never reach consumers through here. */
export const toSignalEvents = (chargerId: ChargerId, events: readonly PowerEvent[]): OutboundSignal[] =>
  events.map((e) => ({
    topic: 'signals.v1',
    key: chargerId,
    value: {
      id: `${chargerId}:power:${e.seq}`,
      chargerId,
      seq: e.seq,
      occurredAt: Instant.toIso(e.at),
      type: e.type,
      session: sessionPowerV1(e.session),
    },
  }));

export const toSessionPowerView = (chargerId: string, s: SessionPowerV1): SessionPowerView => ({
  chargerId,
  transactionRef: s.transactionRef,
  evseId: s.evseId,
  startedAt: s.startedAt,
  endedAt: s.endedAt,
  supply: s.supply,
  lowestOfferedW: s.lowestOfferedW,
  meanOfferedW: s.meanOfferedW,
  meanDrawnW: s.meanDrawnW,
  referenceW: s.referenceW,
  chain: s.chain,
  evidence: s.evidence.chargerEventSeqs,
  sourceSeq: s.sourceSeq,
  policyVersion: s.policyVersion,
});
