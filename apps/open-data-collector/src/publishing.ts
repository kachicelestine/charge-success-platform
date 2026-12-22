import type { FeedEvent, ObservationRelay, RelaySummary } from '@csp/open-data-ingestion';
import { after } from './timer.ts';

export type RelayRunnerOptions = {
  readonly relay: ObservationRelay;
  readonly onPublished: (r: RelaySummary) => void;
  readonly onFailure: (e: unknown, retryInMs: number) => void;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly timer?: typeof after;
};

export type RelayRunner = {
  /** Publishes a poll's facts, after anything still waiting. Never throws; failures retry on their own. */
  forward(events: readonly FeedEvent[]): void;
  /** Publishes whatever the log holds beyond the checkpoint. */
  catchUp(): void;
  /** Stops retrying and waits for the publish in progress. Unpublished facts stay in the log. */
  close(): Promise<void>;
};

/**
 * Runs one feed's relay off the polling path: one publish at a time, in order, and after a failure
 * a catch-up retry with exponential backoff. A broker that is down never slows or stops polling;
 * the facts wait in the log.
 */
export const createRelayRunner = (o: RelayRunnerOptions): RelayRunner => {
  const base = o.retryBaseMs ?? 5_000;
  const max = o.retryMaxMs ?? 300_000;
  const timer = o.timer ?? after;
  let chain: Promise<void> = Promise.resolve();
  let failures = 0;
  let cancelRetry: (() => void) | null = null;
  let closed = false;

  const run = (step: () => Promise<RelaySummary>): void => {
    chain = chain.then(async () => {
      if (closed) return;
      try {
        o.onPublished(await step());
        failures = 0;
      } catch (e) {
        failures++;
        const delay = Math.min(base * 2 ** (failures - 1), max);
        o.onFailure(e, delay);
        if (cancelRetry === null && !closed)
          cancelRetry = timer(delay, () => {
            cancelRetry = null;
            run(() => o.relay.catchUp());
          });
      }
    });
  };

  return {
    forward: (events) => run(() => o.relay.forward(events)),
    catchUp: () => run(() => o.relay.catchUp()),
    async close() {
      closed = true;
      cancelRetry?.();
      await chain;
    },
  };
};
