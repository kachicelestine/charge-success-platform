import type { Instant } from '@csp/shared-kernel';
import type { CoverageSegment, StatusSegment } from './feed-timeline.ts';
import { type EvseDescription, type PublishedStatus, statusLabel } from './published-status.ts';

/** A half-open period [from, to). */
export type TimeWindow = { readonly from: Instant; readonly to: Instant };

/**
 * Status time: a period of one EVSE in one published status, or *unobserved* (status null) while
 * the EVSE was published but the collector didn't see the feed. A rule pack reads these; the
 * description travels with each one, because access hours and rated power can change.
 */
export type StatusInterval = {
  readonly evseKey: string;
  readonly from: Instant;
  readonly to: Instant;
  readonly status: PublishedStatus | null;
  readonly description: EvseDescription | null;
};

/** Sorted, merged and clipped to the window, so a binary search can find the first overlap. */
const normalise = (coverage: readonly CoverageSegment[], w: TimeWindow): CoverageSegment[] => {
  const sorted = coverage
    .map((c) => ({ from: Math.max(c.from, w.from), to: Math.min(c.to, w.to) }))
    .filter((c) => c.from < c.to)
    .sort((a, b) => a.from - b.from);
  const out: { from: number; to: number }[] = [];
  for (const c of sorted) {
    const last = out.at(-1);
    if (last !== undefined && c.from <= last.to) last.to = Math.max(last.to, c.to);
    else out.push({ ...c });
  }
  return out as CoverageSegment[];
};

/** Index of the first coverage segment ending after `t`. */
const firstEndingAfter = (cov: readonly CoverageSegment[], t: number): number => {
  let lo = 0;
  let hi = cov.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((cov[mid] as CoverageSegment).to <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/**
 * Pure: each status segment, clipped to the window and split by coverage. Covered parts keep their
 * status; the rest is unobserved. Every millisecond of a segment inside the window lands in exactly
 * one interval, so observed + unobserved = published time.
 */
export const statusIntervals = (
  segments: readonly StatusSegment[],
  coverage: readonly CoverageSegment[],
  window: TimeWindow,
): StatusInterval[] => {
  const cov = normalise(coverage, window);
  const out: StatusInterval[] = [];
  for (const s of segments) {
    const a = Math.max(s.from, window.from);
    const b = Math.min(s.to, window.to);
    if (a >= b) continue;
    const part = (from: number, to: number, observed: boolean) =>
      out.push({
        evseKey: s.evseKey,
        from: from as Instant,
        to: to as Instant,
        status: observed ? s.status : null,
        description: s.description,
      });
    let cursor = a;
    for (let i = firstEndingAfter(cov, a); i < cov.length && cursor < b; i++) {
      const c = cov[i] as CoverageSegment;
      if (c.from >= b) break;
      if (c.from > cursor) part(cursor, c.from, false);
      const end = Math.min(b, c.to);
      part(Math.max(cursor, c.from), end, true);
      cursor = end;
    }
    if (cursor < b) part(cursor, b, false);
  }
  return out;
};

export type StatusTimeSummary = {
  /** Milliseconds per status label (`Available`, `?WORKING`…), observed time only. */
  readonly observedMs: Readonly<Record<string, number>>;
  readonly unobservedMs: number;
  readonly evses: number;
};

/** Totals for a dashboard or a quick check; rule packs read the intervals themselves. */
export const summariseStatusTime = (intervals: readonly StatusInterval[]): StatusTimeSummary => {
  const observedMs: Record<string, number> = {};
  let unobservedMs = 0;
  const evses = new Set<string>();
  for (const i of intervals) {
    evses.add(i.evseKey);
    const ms = i.to - i.from;
    if (i.status === null) unobservedMs += ms;
    else {
      const label = statusLabel(i.status);
      observedMs[label] = (observedMs[label] ?? 0) + ms;
    }
  }
  return { observedMs, unobservedMs, evses: evses.size };
};
