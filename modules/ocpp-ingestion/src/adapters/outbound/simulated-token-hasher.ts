import { fnv1a64 } from '@csp/shared-kernel';
import type { TokenHasher } from '../../application/ports/token-hasher.ts';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * A vehicle ID's pseudonym for simulated runs: FNV-1a, unkeyed, as base32. Deterministic and fast,
 * and reversible by enumeration, so only for simulated identifiers, never real ones.
 */
export const simulatedPseudonym: TokenHasher['pseudonym'] = (identifier) =>
  [
    ...BigInt(`0x${fnv1a64(identifier)}`)
      .toString(32)
      .padStart(13, '0'),
  ]
    .map((c) => BASE32[Number.parseInt(c, 32)])
    .join('');

/** The hasher offline runs and tests use: the same FNV-1a token hash they always used. */
export const simulatedTokenHasher = (
  hash: TokenHasher['hash'] = (raw) => `tk_${fnv1a64(raw)}`,
): TokenHasher => ({
  hash,
  pseudonym: simulatedPseudonym,
});
