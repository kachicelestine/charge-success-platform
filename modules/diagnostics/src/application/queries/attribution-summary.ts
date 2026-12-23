import type { DiagnosisReadModel, FailureFilter, FailureView } from '../ports/diagnosis-read-model.ts';

export type DomainCounts = Readonly<Record<FailureView['domain'], number>>;

export type AttributionSummary = {
  readonly failures: number;
  readonly byDomain: DomainCounts;
  /** Share answered Unknown: the design doc's target is at most 10% on the mixed-fault scenario. */
  readonly unknownShare: number | null;
  readonly byRule: readonly { readonly rule: string; readonly count: number }[];
};

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const summariseFailures = (failures: readonly FailureView[]): AttributionSummary => {
  const byDomain = { Vehicle: 0, Charger: 0, Power: 0, Service: 0, Unknown: 0 };
  const rules = new Map<string, number>();
  for (const f of failures) {
    byDomain[f.domain]++;
    rules.set(f.rule, (rules.get(f.rule) ?? 0) + 1);
  }
  return {
    failures: failures.length,
    byDomain,
    unknownShare:
      failures.length === 0 ? null : Math.round((byDomain.Unknown / failures.length) * 10_000) / 10_000,
    byRule: [...rules]
      .map(([rule, count]) => ({ rule, count }))
      .sort((a, b) => b.count - a.count || byCode(a.rule, b.rule)),
  };
};

/** Query side of the context. */
export const diagnosisQueries = (rm: DiagnosisReadModel) => ({
  failures: (filter: FailureFilter): Promise<readonly FailureView[]> => rm.failures(filter),
  summary: async (range: Omit<FailureFilter, 'limit' | 'domain'>): Promise<AttributionSummary> =>
    summariseFailures(await rm.failures({ ...range, limit: Number.MAX_SAFE_INTEGER })),
});
export type DiagnosisQueries = ReturnType<typeof diagnosisQueries>;
