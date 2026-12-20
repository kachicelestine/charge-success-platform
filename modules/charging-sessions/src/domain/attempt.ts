import type { AttemptId, Instant, SessionId } from '@csp/shared-kernel';
import type { SuccessPolicy } from './policies.ts';

export type AttemptTrigger = 'PlugIn' | 'Authorize' | 'RemoteStart' | 'TransactionStart';

/** Coarse outcome reasons owned by this context. Root-cause (MREC) classification is diagnostics' job. */
export type FailureReason =
  | 'AuthorizationRejected'
  | 'RemoteStartRejected'
  | 'AuthorizationTimeout'
  | 'AuthorizationError'
  | 'NoTransaction'
  | 'ConnectorFaulted'
  | 'StoppedBeforeThreshold'
  | 'NoEnergyDelivered'
  | 'DecisionWindowExpired'
  | 'StationRebooted';

type AttemptCore = {
  readonly id: AttemptId;
  readonly evseId: number;
  readonly connectorId: number;
  readonly startedAt: Instant;
  readonly trigger: AttemptTrigger;
  /** Set once, when the attempt opens (FirstAttemptPolicy). */
  readonly first: boolean;
  readonly tokenHash: string | null;
  readonly sessionId: SessionId | null;
  readonly transactionRef: string | null;
  readonly energyWh: number;
  /** Charger-event seqs that justify the outcome (evidence-first). */
  readonly evidence: readonly number[];
};

export type OpenAttempt = AttemptCore & {
  readonly status: 'Open';
  readonly authorized: boolean | null;
  readonly chargingSince: Instant | null;
  readonly lastChargingAt: Instant | null;
};

export type DecidedAttempt = AttemptCore & {
  readonly status: 'Succeeded' | 'Failed';
  readonly decidedAt: Instant;
  readonly failureReason: FailureReason | null;
  readonly chargingDurationMs: number;
  readonly policyVersion: string;
};

/** Discriminated union: an Open attempt cannot carry an outcome, a decided one cannot change. */
export type Attempt = OpenAttempt | DecidedAttempt;

export const chargingDuration = (a: OpenAttempt): number =>
  a.chargingSince === null || a.lastChargingAt === null ? 0 : Math.max(0, a.lastChargingAt - a.chargingSince);

/** The SuccessPolicy, applied. Pure; the only place "success" is defined. */
export const meetsSuccessPolicy = (a: OpenAttempt, policy: SuccessPolicy): boolean =>
  a.energyWh >= policy.minEnergyWh &&
  chargingDuration(a) >= policy.minChargingMs &&
  a.lastChargingAt !== null &&
  a.lastChargingAt - a.startedAt <= policy.decisionWindowMs;

export const withEvidence = <A extends Attempt>(a: A, seq: number, max: number): A =>
  a.evidence.includes(seq) ? a : ({ ...a, evidence: [...a.evidence, seq].slice(-max) } as A);

export const succeed = (a: OpenAttempt, at: Instant, policy: SuccessPolicy): DecidedAttempt => ({
  ...base(a),
  status: 'Succeeded',
  decidedAt: at,
  failureReason: null,
  chargingDurationMs: chargingDuration(a),
  policyVersion: policy.version,
});

export const fail = (
  a: OpenAttempt,
  at: Instant,
  reason: FailureReason,
  policy: SuccessPolicy,
): DecidedAttempt => ({
  ...base(a),
  status: 'Failed',
  decidedAt: at,
  failureReason: reason,
  chargingDurationMs: chargingDuration(a),
  policyVersion: policy.version,
});

const base = (a: OpenAttempt) => ({
  id: a.id,
  evseId: a.evseId,
  connectorId: a.connectorId,
  startedAt: a.startedAt,
  trigger: a.trigger,
  first: a.first,
  tokenHash: a.tokenHash,
  sessionId: a.sessionId,
  transactionRef: a.transactionRef,
  energyWh: a.energyWh,
  evidence: a.evidence,
});
