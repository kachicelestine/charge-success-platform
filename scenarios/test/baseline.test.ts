import { describe, expect, it } from 'vitest';
import { BASELINE, runOffline, SMOKE } from '../src/index.ts';

describe('M1 exit criterion: "uptime 99%, success 7x%" is reproducible from a seed', () => {
  it('baseline (seed 42): reported uptime ≥ 99% while FTCSR is in the 70s, and every intent is counted once', async () => {
    const r = await runOffline(BASELINE);
    expect(r.reportedUptimePct).toBeGreaterThanOrEqual(99);
    expect(r.ftcsr).toBeGreaterThanOrEqual(0.7);
    expect(r.ftcsr).toBeLessThan(0.8);
    expect(r.attempts).toBe(r.intents);
  }, 120_000);

  it('is deterministic: same seed, identical report', async () => {
    const a = await runOffline(SMOKE);
    const b = await runOffline(SMOKE);
    expect(a).toEqual(b);
  }, 60_000);

  it('a different seed gives a different fleet', async () => {
    const a = await runOffline(SMOKE);
    const b = await runOffline({ ...SMOKE, seed: 7 });
    expect(a.frames).not.toBe(b.frames);
  }, 60_000);
});
