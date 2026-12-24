import { type AttemptId, err, type Instant, ok, type Result } from '@csp/shared-kernel';

/** Who a failure belongs to. Never guessed: what the evidence can't place is Unknown, with a reason. */
export type FaultDomain = 'Vehicle' | 'Charger' | 'Power' | 'Service';
export type Domain = FaultDomain | 'Unknown';

/**
 * `direct`: the attempt's own evidence names the cause. `pattern`: inferred across sessions, from a
 * verdict on the station's history (v2's `power.supply-exhausted`). `none`: Unknown.
 */
export type Confidence = 'direct' | 'pattern' | 'none';

export type UnknownReason =
  /** The car or the charger can each end a session like this (an unplug, a dropped link). */
  | 'EitherSideCanStop'
  /** Plugged in, no transaction, and nothing says why: a stalled car and a frozen screen look alike. */
  | 'NoTransactionNoCause'
  /** No energy flowed and nothing said whether the car or the charger held it back. */
  | 'NoSuspensionDetail'
  /** The connector faulted without a fault code. */
  | 'FaultWithoutCode'
  /** A fault code this policy doesn't know. */
  | 'UnrecognisedFaultCode'
  /** A known fault code that blames no single side (a ground fault, an emergency stop). */
  | 'FaultCodeEitherSide'
  /** The station restarted and nothing said why. */
  | 'RebootWithoutReason'
  /** The charger said both that the car and that it was holding energy back. */
  | 'ConflictingEvidence'
  /** The attempt stayed open past the success policy's decision window. */
  | 'DecisionWindowExpired'
  /** The attempt arrived after its window's facts had been pruned. */
  | 'EvidenceExpired'
  | 'NoRuleMatched';

export type NextAction =
  | 'CheckAuthorization'
  | 'CheckSiteSupply'
  | 'RemoteReset'
  | 'RemoteResetThenTechnician'
  | 'ReviewOperatorCommand'
  | 'NoChargerAction'
  | 'WatchForRepeats';

/** A ChargeX MREC code, or none with the reason none applies. */
export type Mrec =
  | { readonly code: string; readonly unmappedReason: null }
  | { readonly code: null; readonly unmappedReason: UnmappedReason };

export type UnmappedReason =
  /** MREC lists no code for this cause. */
  | 'NoCodeForCause'
  /** The charger reported a code that has no MREC equivalent. */
  | 'CodeNotInMrec'
  /** Nothing in the evidence carried a code. */
  | 'NoFaultReported';

export type Attribution = {
  readonly domain: Domain;
  /** Set exactly when `domain` is Unknown. */
  readonly unknownReason: UnknownReason | null;
  readonly confidence: Confidence;
  readonly mrec: Mrec;
  /** The rule that decided, e.g. `power.stop-reason`. */
  readonly rule: string;
  readonly nextAction: NextAction;
  /** Seqs of the facts the rule relied on. */
  readonly used: readonly number[];
};

/** A failed attempt, as `charging-sessions` decided it. Diagnostics never re-decides failure. */
export type FailedAttempt = {
  readonly attemptId: AttemptId;
  readonly evseId: number;
  readonly startedAt: Instant;
  readonly decidedAt: Instant;
  readonly failureReason: string;
  /** The charger-event seqs charging-sessions used to decide it: never empty. */
  readonly evidence: readonly number[];
};

export type InvalidFailedAttempt = {
  readonly kind: 'InvalidFailedAttempt';
  readonly attemptId: string;
  readonly problem: 'NoEvidence' | 'DecidedBeforeStart';
};

/** Factory: a failure case's evidence bundle is never empty, so neither is its attempt's. */
export const failedAttempt = (a: FailedAttempt): Result<FailedAttempt, InvalidFailedAttempt> => {
  if (a.evidence.length === 0)
    return err({ kind: 'InvalidFailedAttempt', attemptId: a.attemptId, problem: 'NoEvidence' });
  if (a.decidedAt < a.startedAt)
    return err({ kind: 'InvalidFailedAttempt', attemptId: a.attemptId, problem: 'DecidedBeforeStart' });
  return ok({ ...a, evidence: [...new Set(a.evidence)].sort((x, y) => x - y) });
};

/** Two attributions give the same answer (evidence aside). A different answer is a reclassification. */
export const sameAnswer = (a: Attribution, b: Attribution): boolean =>
  a.domain === b.domain &&
  a.unknownReason === b.unknownReason &&
  a.confidence === b.confidence &&
  a.mrec.code === b.mrec.code &&
  a.mrec.unmappedReason === b.mrec.unmappedReason &&
  a.rule === b.rule &&
  a.nextAction === b.nextAction;
