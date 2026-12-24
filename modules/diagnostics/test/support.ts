import type { AttemptId, Instant } from '@csp/shared-kernel';
import type { FailedAttempt } from '../src/domain/attribution.ts';
import type { EvidenceFact, Fact } from '../src/domain/fact.ts';
import type { SessionSupply } from '../src/domain/supply.ts';

export const T0 = Date.parse('2026-03-02T08:00:00.000Z');
export const SEC = 1_000;
export const MIN = 60_000;
export const at = (ms: number) => (T0 + ms) as Instant;

let seq = 0;
/** Facts get increasing seqs in the order a test builds them, like a charger's event stream. */
export const resetSeq = (n = 0) => {
  seq = n;
};
const next = () => ++seq;

export const status = (
  ms: number,
  evseId: number,
  availability: Extract<EvidenceFact, { kind: 'StatusReported' }>['availability'],
  extra: Partial<
    Pick<Extract<EvidenceFact, { kind: 'StatusReported' }>, 'suspension' | 'errorCode' | 'vendorErrorCode'>
  > = {},
): EvidenceFact => ({
  seq: next(),
  at: at(ms),
  kind: 'StatusReported',
  evseId,
  availability,
  suspension: null,
  errorCode: null,
  vendorErrorCode: null,
  ...extra,
});
export const fault = (
  ms: number,
  evseId: number | null,
  code: string,
  techCode: string | null = null,
): EvidenceFact => ({
  seq: next(),
  at: at(ms),
  kind: 'FaultRaised',
  evseId,
  code,
  techCode,
});
export const booted = (ms: number, reason: string | null): EvidenceFact => ({
  seq: next(),
  at: at(ms),
  kind: 'Booted',
  reason,
});
export const started = (ms: number, evseId: number, transactionRef = `tx-${evseId}`): EvidenceFact => ({
  seq: next(),
  at: at(ms),
  kind: 'TransactionStarted',
  transactionRef,
  evseId,
});
export const chargingState = (
  ms: number,
  transactionRef: string,
  suspension: 'SuspendedEV' | 'SuspendedEVSE' | null,
  evseId: number | null = null,
): EvidenceFact => ({
  seq: next(),
  at: at(ms),
  kind: 'ChargingStateChanged',
  transactionRef,
  evseId,
  suspension,
});
export const ended = (
  ms: number,
  transactionRef: string,
  stopReason: string | null,
  evseId: number | null = null,
): EvidenceFact => ({
  seq: next(),
  at: at(ms),
  kind: 'TransactionEnded',
  transactionRef,
  evseId,
  stopReason,
});
export const command = (
  ms: number,
  c: Extract<EvidenceFact, { kind: 'OperatorCommand' }>['command'],
  evseId: number | null = null,
): EvidenceFact => ({ seq: next(), at: at(ms), kind: 'OperatorCommand', command: c, evseId });
export const tick = (ms: number): Fact => ({ seq: next(), at: at(ms), kind: 'TimeAdvanced' });

export const attempt = (
  failureReason: string,
  o: { id?: string; evseId?: number; startedMs?: number; decidedMs?: number; evidence?: number[] } = {},
): FailedAttempt => ({
  attemptId: (o.id ?? 'CP-1#a1') as AttemptId,
  evseId: o.evseId ?? 1,
  startedAt: at(o.startedMs ?? 0),
  decidedAt: at(o.decidedMs ?? 60 * SEC),
  failureReason,
  evidence: o.evidence ?? [1],
});

/** charger-health's verdict on the session a transaction end closed, matched to it by its seq. */
export const supplyOf = (
  end: EvidenceFact,
  verdict: SessionSupply['verdict'],
  evidence: readonly number[] = [end.seq],
): SessionSupply => ({ sourceSeq: end.seq, endedAt: end.at, verdict, evidence });
