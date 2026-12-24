/**
 * Where the NEVI pack's facts come from (ADR 0023). The composition root passes charger-health's
 * `healthQueries` (`byPort`, `outages`) and diagnostics' `diagnosisQueries` (`failures`), whose
 * results already have these shapes: compliance takes upstream facts as they are (Conformist).
 */
export type PortTimeRow = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly time: { readonly upMs: number; readonly downMs: number; readonly offlineMs: number };
};

export type OutageSegmentRow = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly state: 'Down' | 'Offline';
  readonly stationWide: boolean;
  readonly startedAt: string;
  readonly startedSeq: number;
  readonly endedAt: string | null;
  readonly endedSeq: number | null;
  readonly next: 'Up' | 'Down' | 'Offline' | 'Unknown' | null;
};

export type FailureCaseRow = {
  readonly attemptId: string;
  readonly chargerId: string;
  readonly evseId: number;
  readonly startedAt: string;
  readonly decidedAt: string;
  readonly domain: 'Vehicle' | 'Charger' | 'Power' | 'Service' | 'Unknown';
  readonly confidence: 'direct' | 'pattern' | 'none';
  readonly rule: string;
  readonly mrecCode: string | null;
  readonly policyVersion: string;
  readonly revision: number;
  readonly evidence: readonly number[];
};

export interface PortTimeSource {
  /** Each port's time in whole UTC days [fromDay, toDay). */
  byPort(range: { readonly fromDay: string; readonly toDay: string }): Promise<readonly PortTimeRow[]>;
  /** Outage segments that overlap [from, to). */
  outages(range: { readonly from: string; readonly to: string }): Promise<readonly OutageSegmentRow[]>;
}

export interface FailureCaseSource {
  /** Failure cases whose attempt started in [from, to), at most `limit`. */
  failures(filter: {
    readonly from: string;
    readonly to: string;
    readonly limit: number;
  }): Promise<readonly FailureCaseRow[]>;
}
