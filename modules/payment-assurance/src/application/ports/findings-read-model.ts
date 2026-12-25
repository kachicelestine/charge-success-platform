import type { PaymentFindingKindV1, PaymentFindingStatusV1, PaymentFindingV1 } from '@csp/event-contracts';

/** Query-side view of a finding: its latest revision, as published (a read DTO). */
export type FindingView = PaymentFindingV1;

/** Findings are bucketed by when their hold was placed, in [from, to). */
export type FindingFilter = {
  readonly from: string;
  readonly to: string;
  readonly chargerId?: string;
  readonly kind?: PaymentFindingKindV1;
  readonly status?: PaymentFindingStatusV1;
  readonly limit: number;
};

/** One kind, status and currency: how many findings, and the money they recommend moving now. */
export type FindingCount = {
  readonly kind: PaymentFindingKindV1;
  readonly status: PaymentFindingStatusV1;
  readonly currency: string;
  readonly count: number;
  readonly refundMinor: number;
  readonly releaseMinor: number;
};

export interface FindingsReadModel {
  findings(filter: FindingFilter): Promise<readonly FindingView[]>;
  /** The latest revision of each finding in the range, counted; no rows are loaded. */
  counts(range: Omit<FindingFilter, 'limit' | 'kind' | 'status'>): Promise<readonly FindingCount[]>;
}
