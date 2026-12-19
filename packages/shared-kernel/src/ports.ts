import type { Instant } from './time.ts';

/**
 * Ports for everything non-deterministic. The domain never calls Date.now() or
 * Math.random(): it receives these, so every run can be replayed exactly.
 */
export interface Clock {
  now(): Instant;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export interface Rng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max] (inclusive). */
  int(min: number, max: number): number;
}
