/**
 * NEVI port uptime, 23 CFR 680.116(b):
 *   µ = ((525,600 − (T_outage − T_excluded)) / 525,600) × 100
 * generalised from a year to any observed period. Unknown time (before a port first reports)
 * is outside the period. docs/specs/nevi-uptime.md.
 */
export type PortTime = {
  readonly upMs: number;
  readonly downMs: number;
  readonly offlineMs: number;
  readonly unknownMs: number;
  readonly excludedMs: number;
};

export const zeroTime: PortTime = { upMs: 0, downMs: 0, offlineMs: 0, unknownMs: 0, excludedMs: 0 };

export const addTime = (a: PortTime, b: PortTime): PortTime => ({
  upMs: a.upMs + b.upMs,
  downMs: a.downMs + b.downMs,
  offlineMs: a.offlineMs + b.offlineMs,
  unknownMs: a.unknownMs + b.unknownMs,
  excludedMs: a.excludedMs + b.excludedMs,
});

/** Percent in [0, 100], or null when nothing was observed. */
export const neviUptime = (t: PortTime): number | null => {
  const total = t.upMs + t.downMs + t.offlineMs;
  if (total === 0) return null;
  const outage = t.downMs + t.offlineMs;
  const counted = Math.max(0, outage - Math.min(t.excludedMs, outage));
  return ((total - counted) / total) * 100;
};
