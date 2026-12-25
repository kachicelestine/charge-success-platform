import type { AttemptView } from '@csp/charging-sessions';
import type { FailureView } from '@csp/diagnostics';
import type { Run } from '../real-charger/trace.ts';

export type { Run };

/**
 * The expected answer for each real-charger scenario (ADR 0024), fixed before measuring. Verifier-
 * only, like the simulator's labels: nothing that infers or attributes may import this file.
 */
export type Expected =
  | { readonly status: 'Succeeded' }
  | {
      readonly status: 'Failed';
      readonly domain: FailureView['domain'];
      readonly rule: string;
      readonly mrecCode: string | null;
    };

export const LABELS: Readonly<Record<string, Expected>> = {
  clean: { status: 'Succeeded' },
  // CitrineOS answers a token it doesn't know; the refusal is a service decision.
  'refused-token': {
    status: 'Failed',
    domain: 'Service',
    rule: 'service.authorization-refused',
    mrecCode: null,
  },
  // EVerest reports CX006 and faults the EVSE: the site's supply.
  'under-voltage': { status: 'Failed', domain: 'Power', rule: 'power.fault-code', mrecCode: 'CX006' },
  // CX014 can be the car's or the charger's: the honest answer is Unknown, with the code.
  'pilot-fault': { status: 'Failed', domain: 'Unknown', rule: 'unknown.fault-code', mrecCode: 'CX014' },
  // A derate keeps energy flowing, so the attempt succeeds: lower power is not a failed attempt.
  'over-temperature-derate': { status: 'Succeeded' },
};

export type Graded = {
  readonly name: string;
  readonly expected: Expected | null;
  /** The first attempt that started during the run: the intent the scenario played. */
  readonly attempt: AttemptView | null;
  readonly failure: FailureView | null;
  /** Attempts the pipeline inferred during the run; one is expected. */
  readonly attempts: number;
  readonly ok: boolean;
  readonly why: string;
};

const brief = (a: AttemptView | null, f: FailureView | null): string =>
  a === null
    ? 'no attempt'
    : a.status !== 'Failed'
      ? `${a.status} (${a.energyWh} Wh)`
      : f === null
        ? `Failed ${a.failureReason ?? ''}, no failure case`
        : `Failed ${a.failureReason ?? ''}: ${f.domain}, ${f.rule}, ${f.mrecCode ?? 'no code'}`;

/** Grades each run against its label, by the attempts and failure cases the API served. */
export const gradeRealCharger = (
  runs: readonly Run[],
  attempts: readonly AttemptView[],
  failures: readonly FailureView[],
): Graded[] =>
  runs.map((run) => {
    const expected = LABELS[run.name] ?? null;
    const during = attempts
      .filter((a) => a.startedAt >= run.from && a.startedAt < run.to)
      .sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
    const attempt = during[0] ?? null;
    const failure =
      attempt === null ? null : (failures.find((f) => f.attemptId === attempt.attemptId) ?? null);
    const actual = brief(attempt, failure);
    const verdict = (ok: boolean, why: string): Graded => ({
      name: run.name,
      expected,
      attempt,
      failure,
      attempts: during.length,
      ok,
      why,
    });
    if (expected === null) return verdict(false, `no label for this scenario; got ${actual}`);
    if (attempt === null) return verdict(false, 'no attempt started during the run');
    if (expected.status === 'Succeeded') return verdict(attempt.status === 'Succeeded', actual);
    const ok =
      attempt.status === 'Failed' &&
      failure !== null &&
      failure.domain === expected.domain &&
      failure.rule === expected.rule &&
      failure.mrecCode === expected.mrecCode;
    return verdict(ok, actual);
  });

/** How an expectation reads in the report. */
export const expectedText = (e: Expected | null): string =>
  e === null
    ? 'no label'
    : e.status === 'Succeeded'
      ? 'Succeeded'
      : `Failed: ${e.domain}, ${e.rule}, ${e.mrecCode ?? 'no code'}`;
