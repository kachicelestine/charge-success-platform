import { EXPECTED, type ExpectedAttempt } from '@csp/testing';
import type { ManifestEntry } from '../fleet.ts';
import { type ExpectedAnswer, expectedAnswer, type FaultDomain, isFailing, LABELS } from './labels.ts';

/** The attempt fields the verifier needs; `charging-sessions`' attempt view has them all. */
export type ObservedAttempt = {
  readonly attemptId: string;
  readonly chargerId: string;
  readonly evseId: number;
  readonly startedAt: string;
  readonly status: 'Open' | 'Succeeded' | 'Failed';
  readonly failureReason: string | null;
  readonly first: boolean;
};

/** One expected failed attempt with its hidden label: the key slice 5 grades attribution against. */
export type TruthRow = {
  /** The pipeline's attempt, or null when the pipeline missed it. */
  readonly attemptId: string | null;
  readonly chargerId: string;
  readonly evseId: number;
  readonly version: ManifestEntry['version'];
  readonly behavior: ManifestEntry['behavior'];
  readonly domain: FaultDomain;
  readonly answer: ExpectedAnswer;
  readonly mrec: string | null;
};

export type Mismatch = {
  readonly behavior: ManifestEntry['behavior'];
  readonly chargerId: string;
  readonly evseId: number;
  readonly from: string;
  readonly expected: ExpectedAttempt | null;
  readonly observed: Pick<ObservedAttempt, 'status' | 'failureReason' | 'first'> | null;
};

export type AttemptAccuracy = {
  /** Behaviours played (a retry after a rejection is one behaviour with two attempts). */
  readonly behaviors: number;
  readonly expected: number;
  readonly observed: number;
  /** Observed in the behaviour's time span with the expected status, reason and first-attempt flag. */
  readonly matched: number;
  /** Observed in the span, in order, but with another status, reason or flag. */
  readonly wrong: number;
  /** Expected, but the pipeline counted no attempt for it. */
  readonly missing: number;
  /** Counted by the pipeline in no behaviour's span, or beyond the expected count. */
  readonly unexpected: number;
  readonly byBehavior: Readonly<Record<string, { readonly expected: number; readonly matched: number }>>;
  /** Up to 20 examples, in manifest order. */
  readonly mismatches: readonly Mismatch[];
};

const same = (e: ExpectedAttempt, o: ObservedAttempt) =>
  e.status === o.status && e.reason === o.failureReason && e.first === o.first;

/**
 * Grades the pipeline's attempts against the run manifest. An attempt belongs to a behaviour when
 * it is on the same charger and starts inside the behaviour's span, on the same EVSE or on EVSE 0:
 * a card refused before any plug-in never binds to a connector, so it is counted for the station.
 * A charger plays one behaviour at a time, so spans on one charger never overlap. Attempts and
 * expectations pair up in time order. Pure and deterministic.
 */
export const checkAttempts = (
  manifest: readonly ManifestEntry[],
  observed: readonly ObservedAttempt[],
): { readonly accuracy: AttemptAccuracy; readonly truth: readonly TruthRow[] } => {
  const byPort = new Map<string, ObservedAttempt[]>();
  for (const o of observed) {
    const key = `${o.chargerId}#${o.evseId}`;
    byPort.set(key, [...(byPort.get(key) ?? []), o]);
  }
  for (const list of byPort.values()) list.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const used = new Set<string>();
  const byBehavior: Record<string, { expected: number; matched: number }> = {};
  const mismatches: Mismatch[] = [];
  const truth: TruthRow[] = [];
  let expectedCount = 0;
  let matched = 0;
  let wrong = 0;
  let missing = 0;
  let unexpected = 0;

  const entries = [...manifest].sort(
    (a, b) => a.from.localeCompare(b.from) || a.chargerId.localeCompare(b.chargerId) || a.evseId - b.evseId,
  );
  for (const m of entries) {
    const expected = EXPECTED[m.behavior];
    const inSpan = [
      ...(byPort.get(`${m.chargerId}#${m.evseId}`) ?? []),
      ...(byPort.get(`${m.chargerId}#0`) ?? []),
    ]
      .filter((o) => !used.has(o.attemptId) && o.startedAt >= m.from && o.startedAt <= m.to)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const tally = byBehavior[m.behavior] ?? { expected: 0, matched: 0 };
    byBehavior[m.behavior] = tally;
    expectedCount += expected.length;
    tally.expected += expected.length;
    const note = (e: ExpectedAttempt | null, o: ObservedAttempt | null) => {
      if (mismatches.length < 20)
        mismatches.push({
          behavior: m.behavior,
          chargerId: m.chargerId,
          evseId: m.evseId,
          from: m.from,
          expected: e,
          observed: o && { status: o.status, failureReason: o.failureReason, first: o.first },
        });
    };
    expected.forEach((e, i) => {
      const o = inSpan[i] ?? null;
      if (o) used.add(o.attemptId);
      if (o && same(e, o)) {
        matched++;
        tally.matched++;
      } else if (o) {
        wrong++;
        note(e, o);
      } else {
        missing++;
        note(e, null);
      }
      if (e.status === 'Failed' && isFailing(m.behavior)) {
        const label = LABELS[m.behavior];
        truth.push({
          attemptId: o?.attemptId ?? null,
          chargerId: m.chargerId,
          evseId: m.evseId,
          version: m.version,
          behavior: m.behavior,
          domain: label.domain,
          answer: expectedAnswer(m.behavior, m.version),
          mrec: label.mrec,
        });
      }
    });
    for (const extra of inSpan.slice(expected.length)) {
      used.add(extra.attemptId);
      unexpected++;
      note(null, extra);
    }
  }
  unexpected += observed.filter((o) => !used.has(o.attemptId)).length;

  return {
    accuracy: {
      behaviors: manifest.length,
      expected: expectedCount,
      observed: observed.length,
      matched,
      wrong,
      missing,
      unexpected,
      byBehavior: Object.fromEntries(Object.entries(byBehavior).sort(([a], [b]) => a.localeCompare(b))),
      mismatches,
    },
    truth,
  };
};

export type TruthSummary = {
  readonly failedAttempts: number;
  /** Failed attempts per true domain, and how many of them the evidence can decide. */
  readonly byDomain: Readonly<Record<FaultDomain, { readonly total: number; readonly decidable: number }>>;
  /** Share of failed attempts whose only correct answer is Unknown: the floor for a correct attribution. */
  readonly unknownFloor: number | null;
};

export const summariseTruth = (truth: readonly TruthRow[]): TruthSummary => {
  const byDomain = {
    Vehicle: { total: 0, decidable: 0 },
    Charger: { total: 0, decidable: 0 },
    Power: { total: 0, decidable: 0 },
    Service: { total: 0, decidable: 0 },
  };
  let unknown = 0;
  for (const t of truth) {
    byDomain[t.domain].total++;
    if (t.answer === 'Unknown') unknown++;
    else byDomain[t.domain].decidable++;
  }
  return {
    failedAttempts: truth.length,
    byDomain,
    unknownFloor: truth.length === 0 ? null : Math.round((unknown / truth.length) * 10_000) / 10_000,
  };
};
