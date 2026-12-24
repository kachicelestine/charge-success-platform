import type { ExpectedAnswer, FaultDomain } from './labels.ts';
import type { TruthRow } from './verify.ts';

/** The fields of a diagnosis the grader needs; `diagnostics`' failure view has them all. */
export type ObservedFailure = {
  readonly attemptId: string;
  readonly domain: FaultDomain | 'Unknown';
  readonly rule: string;
  /** `pattern` when the answer was inferred across sessions rather than read off the attempt. */
  readonly confidence: 'direct' | 'pattern' | 'none';
};

/**
 * Design doc 0002 §7 criterion 4, set before measuring: per-domain precision ≥ 90% and recall
 * ≥ 80%, Unknown ≤ 10%, and at most 2% of power failures blamed on the charger.
 */
export const ATTRIBUTION_TARGETS = {
  precision: 0.9,
  recall: 0.8,
  unknownShare: 0.1,
  powerAsCharger: 0.02,
} as const;

const DOMAINS: readonly FaultDomain[] = ['Vehicle', 'Charger', 'Power', 'Service'];
type Answer = ExpectedAnswer | 'Missing';

export type DomainGrade = {
  /** Failed attempts whose true domain is this one. */
  readonly truth: number;
  /** Failed attempts diagnostics attributed to this domain. */
  readonly attributed: number;
  /** Attributed to this domain, and truly this domain's. */
  readonly correct: number;
  /** correct ÷ attributed; null with nothing attributed. */
  readonly precision: number | null;
  /** correct ÷ truth, over every failure of this domain, twins included; null with none. */
  readonly recall: number | null;
};

export type AttributionGrade = {
  readonly failed: number;
  /** Answered exactly as a correct attribution must: the true domain, or Unknown for twins. */
  readonly rightAnswer: number;
  /** Failed attempts with no diagnosis (the attempt was missed, or never classified). */
  readonly missing: number;
  /** Diagnoses for attempts the manifest doesn't expect to fail. */
  readonly extra: number;
  readonly byDomain: Readonly<Record<FaultDomain, DomainGrade>>;
  readonly unknownShare: number | null;
  /** Share of true power failures attributed to the charger: the costly mistake, a wasted truck. */
  readonly powerAsCharger: number | null;
  /** True domain × answer. */
  readonly matrix: Readonly<Record<FaultDomain, Readonly<Record<Answer, number>>>>;
  /** Answers inferred across sessions (confidence `pattern`), and how many named the true domain. */
  readonly pattern: { readonly answered: number; readonly correct: number };
  readonly meetsTargets: boolean;
  /** Each missed target, in words. */
  readonly misses: readonly string[];
};

/** For display: rounded to four places. Targets are checked on the exact counts, never on this. */
const ratio = (n: number, d: number): number | null =>
  d === 0 ? null : Math.round((n / d) * 10_000) / 10_000;
/** Targets in basis points, so the comparisons below are exact integer arithmetic. */
const bp = (target: number): number => Math.round(target * 10_000);
/** n / d < target, exactly (false when there is nothing to divide by). */
const below = (n: number, d: number, target: number): boolean => d > 0 && n * 10_000 < bp(target) * d;
/** n / d > target, exactly. */
const above = (n: number, d: number, target: number): boolean => d > 0 && n * 10_000 > bp(target) * d;

/**
 * Grades diagnostics against the hidden labels, by attempt ID. Recall is over every failure of a
 * domain, so a twin answered Unknown counts against it: the evidence ceiling shows, it isn't hidden.
 * Pure and deterministic.
 */
export const gradeAttribution = (
  truth: readonly TruthRow[],
  failures: readonly ObservedFailure[],
): AttributionGrade => {
  const byId = new Map(failures.map((f) => [f.attemptId, f]));
  const blank = (): Record<Answer, number> => ({
    Vehicle: 0,
    Charger: 0,
    Power: 0,
    Service: 0,
    Unknown: 0,
    Missing: 0,
  });
  const matrix = Object.fromEntries(DOMAINS.map((d) => [d, blank()])) as Record<
    FaultDomain,
    Record<Answer, number>
  >;
  const expectedIds = new Set<string>();
  let rightAnswer = 0;
  let missing = 0;
  let unknown = 0;
  const pattern = { answered: 0, correct: 0 };
  for (const t of truth) {
    if (t.attemptId !== null) expectedIds.add(t.attemptId);
    const observed = t.attemptId === null ? undefined : byId.get(t.attemptId);
    const got: Answer = observed?.domain ?? 'Missing';
    matrix[t.domain][got]++;
    if (observed?.confidence === 'pattern') {
      pattern.answered++;
      if (got === t.domain) pattern.correct++;
    }
    if (got === 'Missing') missing++;
    if (got === 'Unknown') unknown++;
    if (got === t.answer) rightAnswer++;
  }
  const byDomain = Object.fromEntries(
    DOMAINS.map((d) => {
      const truthCount = Object.values(matrix[d]).reduce((a, b) => a + b, 0);
      const attributed = DOMAINS.reduce((n, t) => n + matrix[t][d], 0);
      const correct = matrix[d][d];
      return [
        d,
        {
          truth: truthCount,
          attributed,
          correct,
          precision: ratio(correct, attributed),
          recall: ratio(correct, truthCount),
        },
      ];
    }),
  ) as Record<FaultDomain, DomainGrade>;
  const unknownShare = ratio(unknown, truth.length);
  const powerTotal = byDomain.Power.truth;
  const powerAsCharger = ratio(matrix.Power.Charger, powerTotal);
  const misses: string[] = [];
  for (const d of DOMAINS) {
    const g = byDomain[d];
    if (below(g.correct, g.attributed, ATTRIBUTION_TARGETS.precision))
      misses.push(`${d} precision ${g.precision} < ${ATTRIBUTION_TARGETS.precision}`);
    if (below(g.correct, g.truth, ATTRIBUTION_TARGETS.recall))
      misses.push(`${d} recall ${g.recall} < ${ATTRIBUTION_TARGETS.recall}`);
  }
  if (above(unknown, truth.length, ATTRIBUTION_TARGETS.unknownShare))
    misses.push(`Unknown share ${unknownShare} > ${ATTRIBUTION_TARGETS.unknownShare}`);
  if (above(matrix.Power.Charger, powerTotal, ATTRIBUTION_TARGETS.powerAsCharger))
    misses.push(`power blamed on the charger ${powerAsCharger} > ${ATTRIBUTION_TARGETS.powerAsCharger}`);
  if (missing > 0) misses.push(`${missing} failed attempt(s) without a diagnosis`);
  return {
    failed: truth.length,
    rightAnswer,
    missing,
    extra: failures.filter((f) => !expectedIds.has(f.attemptId)).length,
    byDomain,
    unknownShare,
    powerAsCharger,
    matrix,
    pattern,
    meetsTargets: misses.length === 0,
    misses,
  };
};
