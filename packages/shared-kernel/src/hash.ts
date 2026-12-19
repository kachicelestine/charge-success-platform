/**
 * FNV-1a 64-bit as a hex string: a fast, deterministic, dependency-free hash for
 * building stable identifiers (event IDs, idempotency keys). Not for security.
 */
export const fnv1a64 = (input: string): string => {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i));
    h = (h * prime) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
};
