/** Query-side view of a failure: its latest revision (strings, not domain types: a read DTO). */
export type FailureView = {
  readonly attemptId: string;
  readonly chargerId: string;
  readonly evseId: number;
  readonly failureReason: string;
  readonly startedAt: string;
  readonly decidedAt: string;
  readonly domain: 'Vehicle' | 'Charger' | 'Power' | 'Service' | 'Unknown';
  readonly unknownReason: string | null;
  readonly confidence: 'direct' | 'pattern' | 'none';
  readonly mrecCode: string | null;
  readonly mrecUnmappedReason: string | null;
  readonly rule: string;
  readonly nextAction: string;
  readonly policyVersion: string;
  readonly revision: number;
  readonly evidence: readonly number[];
};

/** Failures are bucketed by the attempt's start time, in [from, to). */
export type FailureFilter = {
  readonly from: string;
  readonly to: string;
  readonly chargerId?: string;
  readonly domain?: FailureView['domain'];
  readonly limit: number;
};

/** How many failures one rule answered with one domain: the attribution report, counted in the store. */
export type FailureCount = {
  readonly domain: FailureView['domain'];
  readonly rule: string;
  readonly count: number;
};

export interface DiagnosisReadModel {
  failures(filter: FailureFilter): Promise<readonly FailureView[]>;
  /** The latest revision of each failure in the range, counted by domain and rule; no rows are loaded. */
  counts(range: Omit<FailureFilter, 'limit' | 'domain'>): Promise<readonly FailureCount[]>;
}
