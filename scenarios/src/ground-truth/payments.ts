import type { FindingView } from '@csp/payment-assurance';
import { type PaymentEntry, type PaymentFault, PROVIDER_FAULTS } from '../payments.ts';

/**
 * Ground truth for the simulated payment provider: the finding each fault it injects must get, and
 * the money a right finding recommends moving. Like the fault labels (`labels.ts`), only the
 * verifier reads this; payment-assurance is graded against answers it can't see.
 */
export type ExpectedFindingKind =
  'DoubleHold' | 'ChargedForFailedAttempt' | 'CaptureExceedsHold' | 'StaleHold';

export const PAYMENT_LABELS: Readonly<
  Record<PaymentFault, { readonly kind: ExpectedFindingKind; readonly cause: string }>
> = {
  doubleTap: {
    kind: 'DoubleHold',
    cause: "The driver's card was held twice for one charge; the second hold is the extra one.",
  },
  chargedForNothing: {
    kind: 'ChargedForFailedAttempt',
    cause: 'Money was captured for an attempt that delivered no energy.',
  },
  overCapture: {
    kind: 'CaptureExceedsHold',
    cause: 'More was captured than the card agreed to, with no incremental authorisation.',
  },
  neverReleased: {
    kind: 'StaleHold',
    cause: 'The price was captured and the rest of the hold was never released.',
  },
  paymentTimeout: {
    kind: 'StaleHold',
    cause: 'The card was approved, the answer never reached the charger, and the hold was never released.',
  },
};

export type Recommendation = { readonly refundMinor: number; readonly releaseMinor: number };

/** What a right finding recommends for a hold, from what the provider did with it. Nothing, if it settled right. */
export const expectedRecommendation = (e: PaymentEntry): Recommendation => {
  const open = Math.max(0, e.authorisedMinor - e.capturedMinor - e.releasedMinor);
  switch (e.fault) {
    case 'doubleTap':
    case 'chargedForNothing':
      return { refundMinor: e.capturedMinor, releaseMinor: open };
    case 'overCapture':
      return { refundMinor: e.capturedMinor - e.authorisedMinor, releaseMinor: 0 };
    case 'neverReleased':
    case 'paymentTimeout':
      return { refundMinor: 0, releaseMinor: open };
    case null:
      return { refundMinor: 0, releaseMinor: 0 };
  }
};

export type FaultGrade = {
  readonly injected: number;
  /** The right kind, the right money, `Open`, and the attempt on the hold's EVSE. */
  readonly found: number;
  readonly wrongKind: number;
  /** The right kind, with other money or status. */
  readonly wrongMoney: number;
  /** The right kind and money, matched to no attempt or to one on another EVSE. */
  readonly wrongAttempt: number;
  readonly missed: number;
};

export type PaymentGrade = {
  readonly holds: number;
  readonly settledRight: number;
  readonly byFault: Readonly<Record<PaymentFault, FaultGrade>>;
  /** Findings on holds the provider settled right. Must be 0. */
  readonly falseFindings: number;
  /** Findings on payment references the provider never issued. Must be 0. */
  readonly strangers: number;
  /**
   * Money the faults took or still hold, in minor units: what every injected fault's right finding
   * recommends, whether or not it was found.
   */
  readonly atIssue: Recommendation;
  /** Every fault found, and nothing else flagged. */
  readonly perfect: boolean;
};

/**
 * Grades payment-assurance's findings against the provider's ledger. A `Withdrawn` finding counts as
 * no finding, as live equals replay treats it (payment-assurance spec §8).
 */
export const gradePayments = (
  ledger: readonly PaymentEntry[],
  findings: readonly FindingView[],
): PaymentGrade => {
  const key = (chargerId: string, ref: string) => `${chargerId}:${ref}`;
  const standing = new Map(
    findings.filter((f) => f.status !== 'Withdrawn').map((f) => [key(f.chargerId, f.paymentRef), f]),
  );
  const byFault = Object.fromEntries(
    PROVIDER_FAULTS.map((f) => [
      f,
      { injected: 0, found: 0, wrongKind: 0, wrongMoney: 0, wrongAttempt: 0, missed: 0 },
    ]),
  ) as Record<PaymentFault, { -readonly [K in keyof FaultGrade]: number }>;
  let falseFindings = 0;
  let settledRight = 0;
  const atIssue = { refundMinor: 0, releaseMinor: 0 };
  for (const e of ledger) {
    const f = standing.get(key(e.chargerId, e.paymentRef));
    standing.delete(key(e.chargerId, e.paymentRef));
    if (e.fault === null) {
      settledRight++;
      if (f !== undefined) falseFindings++;
      continue;
    }
    const g = byFault[e.fault];
    g.injected++;
    const want = expectedRecommendation(e);
    atIssue.refundMinor += want.refundMinor;
    atIssue.releaseMinor += want.releaseMinor;
    if (f === undefined) {
      g.missed++;
      continue;
    }
    if (f.kind !== PAYMENT_LABELS[e.fault].kind) {
      g.wrongKind++;
      continue;
    }
    const got = f.recommendation;
    if (
      got.refundMinor !== want.refundMinor ||
      got.releaseMinor !== want.releaseMinor ||
      f.status !== 'Open'
    ) {
      g.wrongMoney++;
      continue;
    }
    if (f.attempt.evseId !== e.evseId) {
      g.wrongAttempt++;
      continue;
    }
    g.found++;
  }
  const strangers = standing.size;
  const perfect =
    falseFindings === 0 &&
    strangers === 0 &&
    PROVIDER_FAULTS.every((f) => byFault[f].found === byFault[f].injected);
  return { holds: ledger.length, settledRight, byFault, falseFindings, strangers, atIssue, perfect };
};
