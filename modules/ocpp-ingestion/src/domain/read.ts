/**
 * Defensive readers for untrusted payloads. CALL payloads are schema-validated at the edge,
 * but a CALLRESULT can only be interpreted once it is correlated with its CALL, here in the
 * domain, so every read is total: it returns null instead of throwing.
 */
export type Obj = Readonly<Record<string, unknown>>;

export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const obj = (o: unknown, key: string): Obj | null =>
  isObj(o) && isObj(o[key]) ? (o[key] as Obj) : null;
export const str = (o: unknown, key: string): string | null =>
  isObj(o) && typeof o[key] === 'string' ? (o[key] as string) : null;
export const num = (o: unknown, key: string): number | null =>
  isObj(o) && typeof o[key] === 'number' && Number.isFinite(o[key]) ? (o[key] as number) : null;
export const int = (o: unknown, key: string): number | null => {
  const n = num(o, key);
  return n !== null && Number.isInteger(n) ? n : null;
};
export const bool = (o: unknown, key: string): boolean | null =>
  isObj(o) && typeof o[key] === 'boolean' ? (o[key] as boolean) : null;
export const list = (o: unknown, key: string): readonly unknown[] =>
  isObj(o) && Array.isArray(o[key]) ? (o[key] as readonly unknown[]) : [];
