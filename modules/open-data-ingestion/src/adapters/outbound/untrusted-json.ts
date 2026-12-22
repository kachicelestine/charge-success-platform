/**
 * Small readers for JSON from feeds, which is untrusted input: a value is used only once its type is
 * checked, and any string that goes into a record or a message is bounded first.
 */

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const bounded = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);

/** A non-empty string, or null. */
export const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** A finite, non-negative number, also from a numeric string; otherwise null. */
export const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};
