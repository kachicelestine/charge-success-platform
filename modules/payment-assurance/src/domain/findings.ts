import type { Instant } from '@csp/shared-kernel';
import type { AttemptStatus } from './facts.ts';
import { anchorOf, type Hold, totals } from './hold.ts';
import { endOf, type Match, type MatchedBy } from './matching.ts';
import type { Currency } from './money.ts';
import type { PaymentPolicy } from './policy.ts';

export type FindingKind = 'DoubleHold' | 'ChargedForFailedAttempt' | 'CaptureExceedsHold' | 'StaleHold';
export type FindingStatus = 'Open' | 'Resolved' | 'Withdrawn';

/** One hold's finding as published (spec §7). At most one per hold; `revision` counts its answers. */
export type Finding = {
  readonly paymentRef: string;
  readonly kind: FindingKind;
  readonly status: FindingStatus;
  readonly currency: Currency;
  readonly hold: {
    readonly authorised: number;
    readonly captured: number;
    readonly released: number;
    readonly refunded: number;
    readonly open: number;
  };
  readonly recommendation: { readonly refund: number; readonly release: number };
  readonly attempt: {
    readonly attemptId: string | null;
    readonly matchedBy: MatchedBy | 'none';
    readonly status: AttemptStatus | null;
    readonly failureReason: string | null;
    readonly energyWh: number | null;
    readonly evseId: number | null;
    readonly decidedAt: Instant | null;
  };
  readonly placedAt: Instant;
  readonly deadline: Instant;
  readonly policyVersion: string;
  readonly revision: number;
  readonly evidence: {
    readonly paymentEventIds: readonly string[];
    readonly chargerEventSeqs: readonly number[];
  };
};

/** A finding's answer without its revision: what two runs must agree on. */
export type Answer = Omit<Finding, 'revision'>;

/**
 * When a hold is due (spec §6): the driver stopped charging plus `settleWithinMs`; an unmatched
 * hold's anchor plus `orphanAfterMs`; null while its attempt is open or its session still runs.
 */
export const deadlineOf = (h: Hold, match: Match | null, p: PaymentPolicy): Instant | null => {
  if (match === null) return (anchorOf(h) + p.orphanAfterMs) as Instant;
  const end = endOf(match.attempt, match.session);
  return end === null ? null : ((end + p.settleWithinMs) as Instant);
};

/** What the driver's charge delivered: the session's final energy where there is one. */
const deliveredWh = (m: Match): number =>
  m.session === null ? m.attempt.energyWh : Math.max(m.attempt.energyWh, m.session.energyWh);

/**
 * The rules of `payment-assurance/v1` (spec §7) for one due hold. `earlierOpen` says whether
 * another hold on the same attempt was placed before this one and was still open when it was.
 * Null when no rule applies: the clean case. A pure function of the facts, so the arrival order
 * of the facts and the time of the check change nothing.
 */
export const evaluate = (
  h: Hold,
  match: Match | null,
  deadline: Instant,
  earlierOpen: boolean,
  p: PaymentPolicy,
): Answer | null => {
  const now = totals(h);
  const netCaptured = Math.max(0, now.captured - now.refunded);
  let kind: FindingKind | null = null;
  let refund = 0;
  let release = 0;
  if (earlierOpen && now.authorised > 0) {
    kind = 'DoubleHold';
    refund = netCaptured;
    release = now.open;
  } else if (
    match !== null &&
    match.attempt.status === 'Failed' &&
    deliveredWh(match) <= p.noEnergyWh &&
    now.captured > 0
  ) {
    kind = 'ChargedForFailedAttempt';
    refund = netCaptured;
    release = now.open;
  } else if (now.excess > 0) {
    kind = 'CaptureExceedsHold';
    refund = Math.max(0, now.excess - now.refunded);
  } else if (totals(h, deadline).open > 0) {
    kind = 'StaleHold';
    release = now.open;
  }
  if (kind === null) return null;
  return describe(
    h,
    match,
    deadline,
    kind,
    refund + release > 0 ? 'Open' : 'Resolved',
    { refund, release },
    p,
  );
};

/**
 * A finding whose rule no longer applies (spec §7): `Withdrawn`, keeping its last kind, with the
 * hold's money, match and evidence as they are now, so it shows what withdrew it.
 */
export const withdrawal = (
  h: Hold,
  match: Match | null,
  deadline: Instant,
  kind: FindingKind,
  p: PaymentPolicy,
): Answer => describe(h, match, deadline, kind, 'Withdrawn', { refund: 0, release: 0 }, p);

/** A finding's answer: the hold, its match and its evidence, as they are now. */
const describe = (
  h: Hold,
  match: Match | null,
  deadline: Instant,
  kind: FindingKind,
  status: FindingStatus,
  recommendation: { readonly refund: number; readonly release: number },
  p: PaymentPolicy,
): Answer => {
  const now = totals(h);
  const a = match?.attempt ?? null;
  return {
    paymentRef: h.paymentRef,
    kind,
    status,
    currency: now.currency,
    hold: {
      authorised: now.authorised,
      captured: now.captured,
      released: now.released,
      refunded: now.refunded,
      open: now.open,
    },
    recommendation,
    attempt: {
      attemptId: a?.attemptId ?? null,
      matchedBy: match?.by ?? 'none',
      status: a?.status ?? null,
      failureReason: a?.failureReason ?? null,
      energyWh: match === null ? null : deliveredWh(match),
      evseId: a?.evseId ?? null,
      decidedAt: a?.decidedAt ?? null,
    },
    placedAt: anchorOf(h),
    deadline,
    policyVersion: p.version,
    evidence: { paymentEventIds: h.facts.map((f) => f.id), chargerEventSeqs: [...(a?.evidence ?? [])] },
  };
};

/** JSON with keys sorted: a stored aggregate (Postgres `jsonb` reorders keys) compares equal. */
const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(',')}]`
    : v !== null && typeof v === 'object'
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
          .join(',')}}`
      : JSON.stringify(v);

/** The answer in a finding: everything but its revision. */
export const answerOf = (f: Finding): Answer => {
  const { revision: _, ...answer } = f;
  return answer;
};

/** Whether two answers agree on everything a consumer reads. */
export const sameAnswer = (x: Answer, y: Answer): boolean => canonical(x) === canonical(y);
