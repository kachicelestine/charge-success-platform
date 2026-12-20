import type { OutcomeCounts } from '../../domain/metrics.ts';

/** Query-side view of an attempt (strings, not domain types: it is a read DTO). */
export type AttemptView = {
  readonly attemptId: string;
  readonly chargerId: string;
  readonly evseId: number;
  readonly connectorId: number;
  readonly startedAt: string;
  readonly trigger: string;
  readonly first: boolean;
  readonly status: 'Open' | 'Succeeded' | 'Failed';
  readonly decidedAt: string | null;
  readonly failureReason: string | null;
  readonly energyWh: number;
  readonly chargingDurationMs: number;
  readonly sessionId: string | null;
  readonly policyVersion: string;
  readonly evidence: readonly number[];
};

/** Attempts are bucketed by start time, in [from, to). */
export type Range = { readonly from: string; readonly to: string };
export type AttemptFilter = Range & {
  readonly chargerId?: string;
  readonly status?: 'Open' | 'Succeeded' | 'Failed';
  readonly limit: number;
};

export interface ChargingReadModel {
  counts(range: Range & { readonly chargerId?: string }): Promise<OutcomeCounts>;
  countsByCharger(
    range: Range,
  ): Promise<readonly { readonly chargerId: string; readonly counts: OutcomeCounts }[]>;
  countsByDay(
    range: Range & { readonly chargerId?: string },
  ): Promise<readonly { readonly day: string; readonly counts: OutcomeCounts }[]>;
  attempts(filter: AttemptFilter): Promise<readonly AttemptView[]>;
  /** Failed attempts per failure reason, most frequent first (ties by reason, code-unit order). */
  failureReasons(
    range: Range & { readonly chargerId?: string; readonly firstOnly?: boolean },
  ): Promise<readonly { readonly reason: string; readonly count: number }[]>;
}
