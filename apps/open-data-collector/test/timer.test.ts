import { describe, expect, it, vi } from 'vitest';
import { after, MAX_TIMER_MS } from '../src/timer.ts';

describe('after', () => {
  it('waits the whole of a delay longer than setTimeout can hold, re-arming in steps', () => {
    const steps: number[] = [];
    const queue: (() => void)[] = [];
    const fired = vi.fn();
    after(2 * MAX_TIMER_MS + 5, fired, {
      set: (fn, ms) => {
        steps.push(ms);
        queue.push(fn);
        return {} as NodeJS.Timeout;
      },
      clear: () => undefined,
    });
    while (queue.length > 0) queue.shift()?.();
    // A 30-day Retry-After must not become the 1 ms Node gives an over-long setTimeout.
    expect(steps).toEqual([MAX_TIMER_MS, MAX_TIMER_MS, 5]);
    expect(fired).toHaveBeenCalledOnce();
  });

  it('runs a short delay once, and can be cancelled at any step', () => {
    vi.useFakeTimers();
    try {
      const fired = vi.fn();
      after(1_000, fired);
      vi.advanceTimersByTime(999);
      expect(fired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(fired).toHaveBeenCalledOnce();

      const never = vi.fn();
      const cancel = after(5_000, never);
      vi.advanceTimersByTime(4_000);
      cancel();
      vi.advanceTimersByTime(10_000);
      expect(never).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
