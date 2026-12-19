import type { Brand } from './brand.ts';
import { err, ok, type Result } from './result.ts';

/** A point in time as UTC epoch milliseconds. Event time, never wall-clock reads in the domain. */
export type Instant = Brand<number, 'Instant'>;
/** A non-negative span of time in milliseconds. */
export type Duration = Brand<number, 'Duration'>;

export type InvalidTime = { readonly kind: 'InvalidTime'; readonly value: unknown };

export const Instant = {
  ofEpochMs: (ms: number): Result<Instant, InvalidTime> =>
    Number.isSafeInteger(ms) && ms >= 0 ? ok(ms as Instant) : err({ kind: 'InvalidTime', value: ms }),
  /** Parses an RFC 3339 timestamp as OCPP sends it. */
  parse: (iso: string): Result<Instant, InvalidTime> => {
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? err({ kind: 'InvalidTime', value: iso }) : ok(ms as Instant);
  },
  plus: (t: Instant, d: Duration): Instant => (t + d) as Instant,
  minus: (t: Instant, d: Duration): Instant => (t - d) as Instant,
  max: (a: Instant, b: Instant): Instant => (a >= b ? a : b) as Instant,
  min: (a: Instant, b: Instant): Instant => (a <= b ? a : b) as Instant,
  toIso: (t: Instant): string => new Date(t).toISOString(),
} as const;

export const Duration = {
  ms: (ms: number): Duration => {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`Duration must be >= 0, got ${ms}`);
    return Math.round(ms) as Duration;
  },
  seconds: (s: number): Duration => Duration.ms(s * 1_000),
  minutes: (m: number): Duration => Duration.ms(m * 60_000),
  hours: (h: number): Duration => Duration.ms(h * 3_600_000),
  days: (d: number): Duration => Duration.ms(d * 86_400_000),
  between: (from: Instant, to: Instant): Duration => Duration.ms(Math.max(0, to - from)),
  toMinutes: (d: Duration): number => d / 60_000,
} as const;
