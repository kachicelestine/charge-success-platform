/** The longest delay setTimeout takes; Node fires anything longer after 1 ms instead. */
export const MAX_TIMER_MS = 2_147_483_647;

type Timers = {
  readonly set: (fn: () => void, ms: number) => NodeJS.Timeout;
  readonly clear: (t: NodeJS.Timeout) => void;
};

const NODE_TIMERS: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) };

/**
 * Runs `fn` after `delayMs`, however long that is. A wait beyond the timer limit (a Retry-After of
 * a month, say) is re-armed in steps rather than cut short, so the server's wait is kept.
 * Returns a function that cancels whichever step is pending.
 */
export const after = (delayMs: number, fn: () => void, timers: Timers = NODE_TIMERS): (() => void) => {
  let pending: NodeJS.Timeout;
  const arm = (remaining: number): void => {
    const step = Math.min(Math.max(0, remaining), MAX_TIMER_MS);
    pending = timers.set(() => (remaining > step ? arm(remaining - step) : fn()), step);
  };
  arm(delayMs);
  return () => timers.clear(pending);
};
