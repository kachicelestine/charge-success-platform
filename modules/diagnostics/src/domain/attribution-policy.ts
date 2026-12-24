import { Duration } from '@csp/shared-kernel';
import type {
  Attribution,
  Confidence,
  Domain,
  FailedAttempt,
  Mrec,
  NextAction,
  UnknownReason,
  UnmappedReason,
} from './attribution.ts';
import type { EvidenceFact } from './fact.ts';
import { type FaultCodeMeaning, isNoFault, meaningOf } from './mrec.ts';
import type { SessionSupply } from './supply.ts';

/**
 * AttributionPolicy — the single authority on who a failed attempt belongs to
 * (`docs/specs/fault-attribution.md`). Pure and versioned: every failure case records the version
 * that decided it, so a new version never silently rewrites history. Rules, not a model (ADR 0012).
 *
 * The first rule that matches decides, in this order: authorization; evidence too old; power;
 * operator commands; charger faults and restarts; fault codes that blame no single side; who held
 * energy back; otherwise Unknown with the reason the failure itself suggests. Errors are not
 * symmetric, so a policy answers Unknown whenever its evidence doesn't name one side.
 *
 * v1 reads only the attempt and the facts of its own window. v2 also reads charger-health's verdict
 * on the supply of the attempt's own transactions (`signals.v1`, ADR 0021), and adds one pattern
 * rule: a supply `Exhausted` by back-to-back sessions answers Power when nothing flowed and nothing
 * on the car's side explains it. It sits after the direct evidence, because a pattern is weaker than
 * a code or a stop reason, and before the charger's own suspension, which is what a drained site
 * looks like from the charger.
 */
export type AttributionPolicy = {
  readonly version: string;
  /** Facts this long after the decision still belong to the attempt: a stop reason sent after a reboot. */
  readonly postDecisionMs: number;
  /**
   * Evidence and classified cases are kept this long behind the slower of charger events and
   * attempts, so late facts can still reclassify and a lagging attempts topic still finds its
   * evidence. Supply verdicts don't move this horizon; a case waiting for one holds it instead.
   */
  readonly retentionMs: number;
  /**
   * Hard cap behind the charger's own events, for when attempts stop arriving or fall far behind.
   * At least the input topics' retention: a consumer catching up (a fresh deploy, a reset group) can
   * read that far ahead on charger events before the attempts that need them arrive.
   */
  readonly maxRetentionMs: number;
  /**
   * How long past a complete window an attempt whose transaction ended waits for that transaction's
   * supply verdict (ADR 0022). Null: the policy reads no supply verdicts and never waits (v1).
   */
  readonly supplyWaitMs: number | null;
};

export const ATTRIBUTION_POLICY_V1: AttributionPolicy = {
  version: 'attribution/v1',
  postDecisionMs: Duration.minutes(2),
  retentionMs: Duration.hours(6),
  maxRetentionMs: Duration.days(30),
  supplyWaitMs: null,
};

/** v1 plus the supply verdicts on `signals.v1` and the pattern rule that reads them. */
export const ATTRIBUTION_POLICY_V2: AttributionPolicy = {
  ...ATTRIBUTION_POLICY_V1,
  version: 'attribution/v2',
  supplyWaitMs: Duration.minutes(10),
};

/**
 * The policy in force: the one the pipeline diagnoses with and the API reports. A new version
 * replaces it here, once, for every composition root.
 */
export const DEFAULT_ATTRIBUTION_POLICY: AttributionPolicy = ATTRIBUTION_POLICY_V2;

const AUTH_REFUSED = new Set(['AuthorizationRejected', 'RemoteStartRejected']);
const AUTH_UNANSWERED = new Set(['AuthorizationTimeout', 'AuthorizationError']);
/** Stop reasons for a reset or availability change the operator commanded (1.6 and 2.0.1 lists). */
const OPERATOR_STOPS = new Set(['HardReset', 'SoftReset', 'ImmediateReset']);
/** 2.0.1 boot reasons for a restart someone scheduled or commanded. */
const OPERATOR_BOOTS = new Set(['RemoteReset', 'ScheduledReset', 'FirmwareUpdate']);
const MREC_PATTERN = /^CX\d{3}$/;

type Fault = { readonly seq: number; readonly meaning: FaultCodeMeaning | null };

const code = (c: string): Mrec => ({ code: c, unmappedReason: null });
const none = (reason: UnmappedReason): Mrec => ({ code: null, unmappedReason: reason });
const seqs = (facts: readonly { readonly seq: number }[]): number[] =>
  [...new Set(facts.map((f) => f.seq))].sort((a, b) => a - b);

const decided = (
  domain: Exclude<Domain, 'Unknown'>,
  rule: string,
  nextAction: NextAction,
  mrec: Mrec,
  used: readonly { readonly seq: number }[],
  confidence: Confidence = 'direct',
): Attribution => ({ domain, unknownReason: null, confidence, mrec, rule, nextAction, used: seqs(used) });

const unknown = (
  reason: UnknownReason,
  rule: string,
  used: readonly { readonly seq: number }[],
  mrec: Mrec = none('NoFaultReported'),
): Attribution => ({
  domain: 'Unknown',
  unknownReason: reason,
  confidence: 'none',
  mrec,
  rule,
  nextAction: 'WatchForRepeats',
  used: seqs(used),
});

const faultsIn = (facts: readonly EvidenceFact[]): Fault[] => {
  const out: Fault[] = [];
  for (const f of facts) {
    if (f.kind === 'FaultRaised') out.push({ seq: f.seq, meaning: meaningOf(f.code, f.techCode) });
    if (
      f.kind === 'StatusReported' &&
      (!isNoFault(f.errorCode) || (f.vendorErrorCode !== null && MREC_PATTERN.test(f.vendorErrorCode)))
    )
      out.push({
        seq: f.seq,
        meaning: meaningOf(isNoFault(f.errorCode) ? null : f.errorCode, f.vendorErrorCode),
      });
  }
  // The first fault the charger reported names the code, whatever order the facts are held in.
  return out.sort((a, b) => a.seq - b.seq);
};

/** The first fault the charger reported names the code. If it has none, no code applies. */
const mrecOf = (faults: readonly Fault[]): Mrec => {
  const first = faults[0]?.meaning?.mrec;
  return first ? code(first) : none('CodeNotInMrec');
};

/**
 * Attributes one failed attempt. `facts` are the attempt's window: its EVSE's facts, the station's,
 * and its transactions', from its start until shortly after the decision. `supplies` are the supply
 * verdicts of the transactions that ended in it (none under v1). Pure and deterministic: the answer
 * depends on the set of facts and verdicts, never on the order they arrived in.
 */
export const attribute = (
  attempt: FailedAttempt,
  facts: readonly EvidenceFact[],
  opts: { readonly evidenceExpired?: boolean; readonly supplies?: readonly SessionSupply[] } = {},
): Attribution => {
  const reason = attempt.failureReason;
  if (AUTH_REFUSED.has(reason))
    return decided(
      'Service',
      'service.authorization-refused',
      'CheckAuthorization',
      none('NoCodeForCause'),
      [],
    );
  if (AUTH_UNANSWERED.has(reason))
    return decided(
      'Service',
      'service.authorization-unanswered',
      'CheckAuthorization',
      none('NoCodeForCause'),
      [],
    );
  if (opts.evidenceExpired === true) return unknown('EvidenceExpired', 'unknown.evidence-expired', []);

  const stops = facts.filter(
    (f): f is Extract<EvidenceFact, { kind: 'TransactionEnded' }> => f.kind === 'TransactionEnded',
  );
  const stopped = (...reasons: string[]) =>
    stops.filter((s) => s.stopReason !== null && reasons.includes(s.stopReason));
  const boots = facts.filter((f): f is Extract<EvidenceFact, { kind: 'Booted' }> => f.kind === 'Booted');
  const booted = (...reasons: string[]) =>
    boots.filter((b) => b.reason !== null && reasons.includes(b.reason));
  const faults = faultsIn(facts);

  // Power outranks everything: a supply problem makes chargers and cars misbehave too.
  const powerLoss = stopped('PowerLoss');
  if (powerLoss.length)
    return decided('Power', 'power.stop-reason', 'CheckSiteSupply', code('CX015'), powerLoss);
  const powerFaults = faults.filter((f) => f.meaning?.domain === 'Power');
  if (powerFaults.length)
    return decided('Power', 'power.fault-code', 'CheckSiteSupply', mrecOf(powerFaults), powerFaults);
  const quality = stopped('PowerQuality');
  if (quality.length)
    return decided('Power', 'power.stop-reason', 'CheckSiteSupply', none('NoCodeForCause'), quality);

  // The operator restarted or disabled the station: a service decision, not a broken charger.
  const commands = facts.filter(
    (f) => f.kind === 'OperatorCommand' && (f.command === 'Reset' || f.command === 'ChangeAvailability'),
  );
  const operator = [...stopped(...OPERATOR_STOPS), ...booted(...OPERATOR_BOOTS), ...commands];
  if (operator.length)
    return decided(
      'Service',
      'service.operator-command',
      'ReviewOperatorCommand',
      none('NoCodeForCause'),
      operator,
    );

  const chargerFaults = faults.filter((f) => f.meaning?.domain === 'Charger');
  if (chargerFaults.length)
    return decided(
      'Charger',
      'charger.fault-code',
      'RemoteResetThenTechnician',
      mrecOf(chargerFaults),
      chargerFaults,
    );
  const restart = [...stopped('Reboot'), ...booted('Watchdog')];
  if (restart.length) {
    const powerUp = booted('PowerUp');
    if (powerUp.length)
      return unknown('ConflictingEvidence', 'unknown.conflicting-evidence', [...restart, ...powerUp]);
    return decided('Charger', 'charger.restart', 'WatchForRepeats', none('NoCodeForCause'), restart);
  }

  const unrecognised = faults.filter((f) => f.meaning === null);
  if (unrecognised.length)
    return unknown('UnrecognisedFaultCode', 'unknown.fault-code', unrecognised, none('CodeNotInMrec'));
  if (faults.length) return unknown('FaultCodeEitherSide', 'unknown.fault-code', faults, mrecOf(faults));

  // Who held energy back while the car was plugged in.
  const suspended = (s: 'SuspendedEV' | 'SuspendedEVSE') =>
    facts.filter(
      (f) => (f.kind === 'StatusReported' || f.kind === 'ChargingStateChanged') && f.suspension === s,
    );
  const byCharger = suspended('SuspendedEVSE');
  const byCar = [...suspended('SuspendedEV'), ...stopped('StoppedByEV')];
  if (byCharger.length && byCar.length)
    return unknown('ConflictingEvidence', 'unknown.conflicting-evidence', [...byCharger, ...byCar]);

  // A pattern across sessions (v2): back-to-back sessions drained the site, so nothing flowed. Only
  // when nothing on the car's side explains it; the verdict's evidence is the chain behind it.
  const exhausted = (opts.supplies ?? []).filter((x) => x.verdict === 'Exhausted');
  if (reason === 'NoEnergyDelivered' && byCar.length === 0 && exhausted.length)
    return decided(
      'Power',
      'power.supply-exhausted',
      'CheckSiteSupply',
      none('NoCodeForCause'),
      exhausted.flatMap((x) => x.evidence.map((seq) => ({ seq }))),
      'pattern',
    );
  if (byCharger.length)
    return decided('Charger', 'charger.suspended-evse', 'RemoteReset', none('NoFaultReported'), byCharger);
  const stoppedByEv = stopped('StoppedByEV');
  if (stoppedByEv.length)
    return decided('Vehicle', 'vehicle.stopped-by-ev', 'NoChargerAction', none('NoCodeForCause'), byCar);
  if (byCar.length)
    return decided('Vehicle', 'vehicle.suspended-ev', 'NoChargerAction', none('NoCodeForCause'), byCar);

  // Nothing names a side: Unknown, with the reason the failure itself suggests.
  switch (reason) {
    case 'ConnectorFaulted':
      return unknown(
        'FaultWithoutCode',
        'unknown.no-cause',
        facts.filter((f) => f.kind === 'StatusReported' && f.availability === 'Faulted'),
      );
    case 'StationRebooted':
      return unknown('RebootWithoutReason', 'unknown.no-cause', boots);
    case 'NoTransaction':
      return unknown('NoTransactionNoCause', 'unknown.no-cause', []);
    case 'StoppedBeforeThreshold':
      return unknown('EitherSideCanStop', 'unknown.no-cause', stops);
    case 'NoEnergyDelivered':
      return unknown('NoSuspensionDetail', 'unknown.no-cause', stops);
    case 'DecisionWindowExpired':
      return unknown('DecisionWindowExpired', 'unknown.no-cause', []);
    default:
      return unknown('NoRuleMatched', 'unknown.no-cause', []);
  }
};
