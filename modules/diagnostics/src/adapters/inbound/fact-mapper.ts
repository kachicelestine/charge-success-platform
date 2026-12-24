import type { AttemptEventV1, ChargerEventV1, SignalEventV1 } from '@csp/event-contracts';
import { AttemptId, Instant } from '@csp/shared-kernel';
import { type FailedAttempt, failedAttempt } from '../../domain/attribution.ts';
import type { Fact, Suspension } from '../../domain/fact.ts';
import type { SessionSupply, SupplyVerdict } from '../../domain/supply.ts';

const suspension = (s: string | null): Suspension | null =>
  s === 'SuspendedEV' || s === 'SuspendedEVSE' ? s : null;

/**
 * Translates the Published Language (`charger-events.v1`) into diagnostics' Fact. Every event maps to
 * something, at least `TimeAdvanced`, so the seq high-water mark and the watermark see the whole
 * stream. Unknown future event types are tolerated. Null only when the event's time can't be read.
 */
export const toFact = (e: ChargerEventV1): Fact | null => {
  const at = Instant.parse(e.occurredAt);
  if (!at.ok) return null;
  const base = { seq: e.seq, at: at.value };
  switch (e.type) {
    case 'ConnectorStatusReported':
      return {
        ...base,
        kind: 'StatusReported',
        evseId: e.data.evseId,
        availability: e.data.availability,
        suspension: suspension(e.data.phase),
        errorCode: e.data.errorCode === 'NoError' ? null : e.data.errorCode,
        vendorErrorCode: e.data.vendorErrorCode,
      };
    case 'DeviceEventReported':
      // A problem the charger raised. Cleared problems and plain monitoring values are not faults.
      return !e.data.cleared && (e.data.variable === 'Problem' || e.data.techCode !== null)
        ? {
            ...base,
            kind: 'FaultRaised',
            evseId: e.data.evseId,
            code: e.data.actualValue,
            techCode: e.data.techCode,
          }
        : { ...base, kind: 'TimeAdvanced' };
    case 'ChargerBooted':
      return { ...base, kind: 'Booted', reason: e.data.reason };
    case 'TransactionStarted':
      return {
        ...base,
        kind: 'TransactionStarted',
        transactionRef: e.data.transactionRef,
        evseId: e.data.evseId,
      };
    case 'ChargingStateChanged':
      return {
        ...base,
        kind: 'ChargingStateChanged',
        transactionRef: e.data.transactionRef,
        evseId: e.data.evseId,
        suspension: suspension(e.data.state),
      };
    case 'TransactionEnded':
      return {
        ...base,
        kind: 'TransactionEnded',
        transactionRef: e.data.transactionRef,
        evseId: e.data.evseId,
        stopReason: e.data.stopReason,
      };
    case 'RemoteCommandIssued':
      return e.data.accepted
        ? { ...base, kind: 'OperatorCommand', command: e.data.command, evseId: e.data.evseId }
        : { ...base, kind: 'TimeAdvanced' };
    default:
      return { ...base, kind: 'TimeAdvanced' };
  }
};

const VERDICTS: ReadonlySet<string> = new Set<SupplyVerdict>([
  'Full',
  'Limited',
  'Depleting',
  'Exhausted',
  'Unknown',
]);

export type MappedSupply =
  | { readonly kind: 'Supply'; readonly seq: number; readonly supply: SessionSupply | null }
  | { readonly kind: 'Invalid'; readonly reason: string };

/**
 * Translates `signals.v1`. Only `SessionPowerSummarised` carries a supply verdict; any other kind
 * still moves the seq high-water mark. The verdict is an extensible enum: one this context doesn't
 * know reads as `Unknown`, which no rule acts on.
 */
export const toSupply = (e: SignalEventV1): MappedSupply => {
  if (e.type !== 'SessionPowerSummarised') return { kind: 'Supply', seq: e.seq, supply: null };
  const endedAt = Instant.parse(e.session.endedAt);
  if (!endedAt.ok) return { kind: 'Invalid', reason: 'UnparseableTime' };
  return {
    kind: 'Supply',
    seq: e.seq,
    supply: {
      sourceSeq: e.session.sourceSeq,
      endedAt: endedAt.value,
      verdict: VERDICTS.has(e.session.supply) ? (e.session.supply as SupplyVerdict) : 'Unknown',
      evidence: [...new Set(e.session.evidence.chargerEventSeqs)].sort((x, y) => x - y),
    },
  };
};

export type MappedAttempt =
  | {
      readonly kind: 'Attempt';
      readonly seq: number;
      readonly at: Instant;
      readonly failed: FailedAttempt | null;
    }
  | { readonly kind: 'Invalid'; readonly reason: string };

/**
 * Translates `attempts.v1`. Only `AttemptFailed` needs a diagnosis, but every event says how far
 * charging-sessions has reported the station, which decides how long evidence is kept.
 */
export const toFailedAttempt = (e: AttemptEventV1): MappedAttempt => {
  const at = Instant.parse(e.occurredAt);
  if (!at.ok) return { kind: 'Invalid', reason: 'UnparseableTime' };
  if (e.type !== 'AttemptFailed') return { kind: 'Attempt', seq: e.seq, at: at.value, failed: null };
  const a = e.attempt;
  const id = AttemptId(a.attemptId);
  const startedAt = Instant.parse(a.startedAt);
  const decidedAt = a.decidedAt === null ? null : Instant.parse(a.decidedAt);
  if (!id.ok || !startedAt.ok || decidedAt === null || !decidedAt.ok || a.failureReason === null)
    return { kind: 'Invalid', reason: 'AttemptFailed without an id, times or a failure reason' };
  // attempts.v1 doesn't order the two times. Both are charger times, and a charger clock that steps
  // back between the start and the decision reverses them. The later one is taken as the decision,
  // so the failed attempt still gets its case instead of being dropped.
  const made = failedAttempt({
    attemptId: id.value,
    evseId: a.evseId,
    startedAt: startedAt.value,
    decidedAt: Math.max(decidedAt.value, startedAt.value) as Instant,
    failureReason: a.failureReason,
    evidence: a.evidence.chargerEventSeqs,
  });
  return made.ok
    ? { kind: 'Attempt', seq: e.seq, at: at.value, failed: made.value }
    : { kind: 'Invalid', reason: made.error.problem };
};
