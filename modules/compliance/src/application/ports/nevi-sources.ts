/**
 * Where the NEVI pack's facts come from (ADR 0023). The composition root passes charger-health's
 * `healthQueries` (`portTimeAndOutages`) and diagnostics' `diagnosisQueries` (`failures`), whose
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
  readonly previous: 'Up' | 'Down' | 'Offline' | 'Unknown';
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
  /**
   * Each port's time in whole UTC days [fromDay, toDay), and the outage segments that overlap those
   * days, read from one snapshot: a segment that closed between two reads would pair with port time
   * from before it closed.
   */
  portTimeAndOutages(range: { readonly fromDay: string; readonly toDay: string }): Promise<{
    readonly ports: readonly PortTimeRow[];
    readonly segments: readonly OutageSegmentRow[];
  }>;
}

export interface FailureCaseSource {
  /** Failure cases whose attempt started in [from, to), at most `limit`. */
  failures(filter: {
    readonly from: string;
    readonly to: string;
    readonly limit: number;
  }): Promise<readonly FailureCaseRow[]>;
}
