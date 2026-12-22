/**
 * When to poll a feed next. Courtesy first: these are public servers run by operators who owe us
 * nothing, so a failing feed is polled less often, never more, and a server's Retry-After wins.
 */
export type PollSchedulePolicy = {
  /** Spread polls by up to this fraction of the interval, so feeds never fire in lockstep. */
  readonly jitter: number;
  /** The longest wait after repeated failures, jitter included (a longer interval or Retry-After still wins). */
  readonly maxBackoffMs: number;
};

export const DEFAULT_POLL_SCHEDULE: PollSchedulePolicy = { jitter: 0.1, maxBackoffMs: 6 * 3_600_000 };

/**
 * @param intervalMs the feed's normal interval
 * @param consecutiveFailures failed polls in a row, 0 after a poll that got data
 * @param retryAfterMs the server's Retry-After, if it sent one
 * @param random a uniform number in [0, 1), from an Rng port
 */
export const nextPollDelayMs = (
  intervalMs: number,
  consecutiveFailures: number,
  retryAfterMs: number | null,
  random: number,
  policy: PollSchedulePolicy = DEFAULT_POLL_SCHEDULE,
): number => {
  const backoff = Math.min(intervalMs * 2 ** Math.min(consecutiveFailures, 30), policy.maxBackoffMs);
  const base = Math.max(intervalMs, backoff);
  const jittered = base * (1 + policy.jitter * (2 * random - 1));
  // The cap applies after jitter, so it really is the longest wait; a normal interval keeps its jitter.
  const ceiling = Math.max(policy.maxBackoffMs, intervalMs * (1 + policy.jitter));
  return Math.round(Math.max(Math.min(jittered, ceiling), retryAfterMs ?? 0, 1_000));
};
