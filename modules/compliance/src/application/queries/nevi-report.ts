import { err, type Instant, ok, type Result } from '@csp/shared-kernel';
import {
  assessNeviUptime,
  type NeviPack,
  type NeviUptime,
  US_NEVI_680_116_V1,
} from '../../domain/nevi-uptime.ts';
import type { FailureCaseSource, PortTimeSource } from '../ports/nevi-sources.ts';

export type NeviReport = NeviUptime & { readonly fromDay: string; readonly toDay: string };
export type NeviReportError = { readonly kind: 'TooManyFailures'; readonly limit: number };

const DAY = 86_400_000;
const instant = (iso: string) => Date.parse(iso) as Instant;
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Use case: the NEVI report over whole UTC days. A segment can start before the window, and an attempt
 * before its segment, so failure cases are read from a day before the earliest segment: a failed
 * attempt is decided within minutes of its start. Rather than answer from part of them, the report
 * refuses a range that holds more than `maxFailures` failed attempts.
 */
export const neviQueries = (deps: {
  readonly ports: PortTimeSource;
  readonly failures: FailureCaseSource;
  readonly pack?: NeviPack;
  readonly maxFailures?: number;
}) => ({
  async uptime(range: {
    readonly fromDay: string;
    readonly toDay: string;
  }): Promise<Result<NeviReport, NeviReportError>> {
    const window = {
      from: instant(`${range.fromDay}T00:00:00.000Z`),
      to: instant(`${range.toDay}T00:00:00.000Z`),
    };
    const [ports, rows] = await Promise.all([
      deps.ports.byPort(range),
      deps.ports.outages({ from: iso(window.from), to: iso(window.to) }),
    ]);
    // A loop, not Math.min(...rows): a year of a large fleet's segments would overflow the call stack.
    let earliest: number = window.from;
    for (const s of rows) earliest = Math.min(earliest, instant(s.startedAt));
    const limit = deps.maxFailures ?? 1_000_000;
    const cases = await deps.failures.failures({ from: iso(earliest - DAY), to: iso(window.to), limit });
    if (cases.length >= limit) return err({ kind: 'TooManyFailures', limit });
    const report = assessNeviUptime(
      window,
      ports.map((p) => ({
        chargerId: p.chargerId,
        evseId: p.evseId,
        upMs: p.time.upMs,
        downMs: p.time.downMs,
        offlineMs: p.time.offlineMs,
      })),
      rows.map((s) => ({
        ...s,
        startedAt: instant(s.startedAt),
        endedAt: s.endedAt === null ? null : instant(s.endedAt),
      })),
      cases.map((c) => ({ ...c, startedAt: instant(c.startedAt), decidedAt: instant(c.decidedAt) })),
      deps.pack ?? US_NEVI_680_116_V1,
    );
    return ok({ fromDay: range.fromDay, toDay: range.toDay, ...report });
  },
});
export type NeviQueries = ReturnType<typeof neviQueries>;
