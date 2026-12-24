import type {
  DiagnosisReadModel,
  FailureCount,
  FailureFilter,
  FailureView,
} from '../ports/diagnosis-read-model.ts';

export type DomainCounts = Readonly<Record<FailureView['domain'], number>>;

export type AttributionSummary = {
  readonly failures: number;
  readonly byDomain: DomainCounts;
  /** Share answered Unknown: the design doc's target is at most 10% on the mixed-fault scenario. */
  readonly unknownShare: number | null;
  readonly byRule: readonly { readonly rule: string; readonly count: number }[];
};

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The report from counts by domain and rule: what the API serves, counted by the store. */
export const summariseCounts = (counts: readonly FailureCount[]): AttributionSummary => {
  const byDomain = { Vehicle: 0, Charger: 0, Power: 0, Service: 0, Unknown: 0 };
  const rules = new Map<string, number>();
  let failures = 0;
  for (const c of counts) {
    byDomain[c.domain] += c.count;
    rules.set(c.rule, (rules.get(c.rule) ?? 0) + c.count);
    failures += c.count;
  }
  return {
    failures,
    byDomain,
    unknownShare: failures === 0 ? null : Math.round((byDomain.Unknown / failures) * 10_000) / 10_000,
    byRule: [...rules]
      .map(([rule, count]) => ({ rule, count }))
      .sort((a, b) => b.count - a.count || byCode(a.rule, b.rule)),
  };
};

/** The same report from the failures themselves: what a reader of `/v1/failures` can check it against. */
export const summariseFailures = (failures: readonly FailureView[]): AttributionSummary =>
  summariseCounts(failures.map((f) => ({ domain: f.domain, rule: f.rule, count: 1 })));

/** Query side of the context. */
export const diagnosisQueries = (rm: DiagnosisReadModel) => ({
  failures: (filter: FailureFilter): Promise<readonly FailureView[]> => rm.failures(filter),
  summary: async (range: Omit<FailureFilter, 'limit' | 'domain'>): Promise<AttributionSummary> =>
    summariseCounts(await rm.counts(range)),
});
export type DiagnosisQueries = ReturnType<typeof diagnosisQueries>;
