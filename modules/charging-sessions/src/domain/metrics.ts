/**
 * Metric formulas (docs/specs/metric-ftcsr.md). Pure, so the SQL read model can be tested
 * against them on the same data.
 */
export type OutcomeCounts = {
  readonly firstSucceeded: number;
  readonly firstFailed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly open: number;
};

export const emptyCounts: OutcomeCounts = {
  firstSucceeded: 0,
  firstFailed: 0,
  succeeded: 0,
  failed: 0,
  open: 0,
};

export const countOutcome = (
  c: OutcomeCounts,
  a: { status: 'Open' | 'Succeeded' | 'Failed'; first: boolean },
): OutcomeCounts => ({
  firstSucceeded: c.firstSucceeded + (a.first && a.status === 'Succeeded' ? 1 : 0),
  firstFailed: c.firstFailed + (a.first && a.status === 'Failed' ? 1 : 0),
  succeeded: c.succeeded + (a.status === 'Succeeded' ? 1 : 0),
  failed: c.failed + (a.status === 'Failed' ? 1 : 0),
  open: c.open + (a.status === 'Open' ? 1 : 0),
});

/** FTCSR = successful first attempts ÷ decided first attempts. Undefined (null) with no data. */
export const ftcsr = (c: OutcomeCounts): number | null => {
  const d = c.firstSucceeded + c.firstFailed;
  return d === 0 ? null : c.firstSucceeded / d;
};

/** Attempt success rate over all decided attempts, retries included. */
export const attemptSuccessRate = (c: OutcomeCounts): number | null => {
  const d = c.succeeded + c.failed;
  return d === 0 ? null : c.succeeded / d;
};
