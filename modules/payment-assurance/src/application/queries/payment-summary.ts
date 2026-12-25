import type { PaymentFindingKindV1, PaymentFindingStatusV1 } from '@csp/event-contracts';
import { byCode } from '../../domain/facts.ts';
import { sumMinor } from '../../domain/money.ts';
import type {
  FindingCount,
  FindingFilter,
  FindingsReadModel,
  FindingView,
} from '../ports/findings-read-model.ts';

export type PaymentSummary = {
  /** Findings that still apply (not withdrawn). */
  readonly findings: number;
  readonly open: number;
  readonly resolved: number;
  readonly byKind: readonly {
    readonly kind: PaymentFindingKindV1;
    readonly open: number;
    readonly resolved: number;
  }[];
  /** Money the open findings recommend moving now, per currency, in minor units. Exact, or a RangeError. */
  readonly atIssue: readonly {
    readonly currency: string;
    readonly refundMinor: number;
    readonly releaseMinor: number;
  }[];
};

const KINDS: readonly PaymentFindingKindV1[] = [
  'DoubleHold',
  'ChargedForFailedAttempt',
  'CaptureExceedsHold',
  'StaleHold',
];

/** The summary from counts: what the API serves. A withdrawn finding counts nowhere. */
export const summariseFindingCounts = (counts: readonly FindingCount[]): PaymentSummary => {
  const kinds = new Map<string, { open: number; resolved: number }>(
    KINDS.map((k) => [k, { open: 0, resolved: 0 }]),
  );
  const money = new Map<string, { refundMinor: number; releaseMinor: number }>();
  let open = 0;
  let resolved = 0;
  for (const c of counts) {
    if (c.status === 'Withdrawn') continue;
    const k = kinds.get(c.kind) ?? { open: 0, resolved: 0 };
    kinds.set(c.kind, k);
    if (c.status === 'Open') {
      k.open += c.count;
      open += c.count;
      const m = money.get(c.currency) ?? { refundMinor: 0, releaseMinor: 0 };
      m.refundMinor = sumMinor(m.refundMinor, c.refundMinor);
      m.releaseMinor = sumMinor(m.releaseMinor, c.releaseMinor);
      money.set(c.currency, m);
    } else {
      k.resolved += c.count;
      resolved += c.count;
    }
  }
  return {
    findings: open + resolved,
    open,
    resolved,
    byKind: [...kinds].map(([kind, v]) => ({ kind: kind as PaymentFindingKindV1, ...v })),
    atIssue: [...money]
      .map(([currency, m]) => ({ currency, ...m }))
      .sort((a, b) => byCode(a.currency, b.currency)),
  };
};

/** The same summary from the findings themselves, to check the counted one against. */
export const summariseFindings = (findings: readonly FindingView[]): PaymentSummary =>
  summariseFindingCounts(
    findings.map((f) => ({
      kind: f.kind,
      status: f.status as PaymentFindingStatusV1,
      currency: f.currency,
      count: 1,
      refundMinor: f.recommendation.refundMinor,
      releaseMinor: f.recommendation.releaseMinor,
    })),
  );

/** Query side of the context. */
export const paymentQueries = (rm: FindingsReadModel) => ({
  findings: (filter: FindingFilter): Promise<readonly FindingView[]> => rm.findings(filter),
  summary: async (range: Omit<FindingFilter, 'limit' | 'kind' | 'status'>): Promise<PaymentSummary> =>
    summariseFindingCounts(await rm.counts(range)),
});
export type PaymentQueries = ReturnType<typeof paymentQueries>;
