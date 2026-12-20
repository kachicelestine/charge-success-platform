import { attemptSuccessRate, ftcsr, type OutcomeCounts } from '../../domain/metrics.ts';
import type { AttemptFilter, AttemptView, ChargingReadModel, Range } from '../ports/charging-read-model.ts';

export type MetricSummary = {
  readonly counts: OutcomeCounts;
  /** Successful first attempts ÷ decided first attempts (docs/specs/metric-ftcsr.md). */
  readonly ftcsr: number | null;
  readonly attemptSuccessRate: number | null;
};

const summarise = (counts: OutcomeCounts): MetricSummary => ({
  counts,
  ftcsr: ftcsr(counts),
  attemptSuccessRate: attemptSuccessRate(counts),
});

/** Query side of the context: metrics computed with the domain's formulas over the read model. */
export const chargingQueries = (rm: ChargingReadModel) => ({
  fleet: async (range: Range & { readonly chargerId?: string }): Promise<MetricSummary> =>
    summarise(await rm.counts(range)),
  byCharger: async (range: Range) =>
    (await rm.countsByCharger(range)).map((r) => ({ chargerId: r.chargerId, ...summarise(r.counts) })),
  byDay: async (range: Range & { readonly chargerId?: string }) =>
    (await rm.countsByDay(range)).map((r) => ({ day: r.day, ...summarise(r.counts) })),
  attempts: (filter: AttemptFilter): Promise<readonly AttemptView[]> => rm.attempts(filter),
  failureReasons: (range: Range & { readonly chargerId?: string; readonly firstOnly?: boolean }) =>
    rm.failureReasons(range),
});
export type ChargingQueries = ReturnType<typeof chargingQueries>;
