import type { Rng } from './ports.ts';

/**
 * Deterministic, seedable PRNG (mulberry32). Same seed, same sequence, on every
 * machine. Used by simulations and property tests; not for cryptography.
 */
export const seededRng = (seed: number): Rng => {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
  };
};

/** Deterministic IDs derived from a seed and a counter: `<prefix>_<seed>_<n>`. */
export const sequentialIds = (namespace: string) => {
  let n = 0;
  return { next: (prefix: string) => `${prefix}_${namespace}_${(++n).toString(36)}` };
};
