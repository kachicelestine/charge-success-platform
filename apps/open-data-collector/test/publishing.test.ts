import type { FeedEvent, ObservationRelay, RelaySummary } from '@csp/open-data-ingestion';
import { describe, expect, it, vi } from 'vitest';
import { createRelayRunner } from '../src/publishing.ts';

/** A relay that records calls and fails while `down` is set. */
const fakeRelay = () => {
  const calls: string[] = [];
  let down = false;
  let seq = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const step =
    (name: string) =>
    async (events?: readonly FeedEvent[]): Promise<RelaySummary> => {
      calls.push(name);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight--;
      if (down) throw new Error('broker unavailable');
      seq += events?.length ?? 1;
      return { published: events?.length ?? 1, seq };
    };
  const relay: ObservationRelay = {
    catchUp: step('catchUp'),
    forward: step('forward'),
    publishedSeq: () => seq,
  };
  return { relay, calls, setDown: (d: boolean) => (down = d), maxInFlight: () => maxInFlight };
};

/** A timer the test fires by hand. */
const manualTimer = () => {
  const pending: { ms: number; fn: () => void }[] = [];
  return {
    pending,
    timer: (ms: number, fn: () => void) => {
      const entry = { ms, fn };
      pending.push(entry);
      return () => pending.splice(pending.indexOf(entry), 1);
    },
    fire: () => pending.shift()?.fn(),
  };
};

/** Waits for the runner to reach a state, however busy the event loop is (bounded). */
const until = (ready: () => boolean) =>
  vi.waitFor(
    () => {
      if (!ready()) throw new Error('not yet');
    },
    { timeout: 5_000, interval: 1 },
  );
/** Only to show that nothing more happens: a short wait can't make these tests fail falsely. */
const settle = () => new Promise((r) => setTimeout(r, 20));
const events = (n: number) => Array.from({ length: n }) as FeedEvent[];

describe('relay runner', () => {
  it('publishes one step at a time, in the order asked', async () => {
    const { relay, calls, maxInFlight } = fakeRelay();
    const published: number[] = [];
    const runner = createRelayRunner({
      relay,
      onPublished: (r) => published.push(r.seq),
      onFailure: () => undefined,
    });
    runner.catchUp();
    runner.forward(events(2));
    runner.forward(events(3));
    await until(() => published.length === 3);
    expect(calls).toEqual(['catchUp', 'forward', 'forward']);
    expect(published).toEqual([1, 3, 6]);
    expect(maxInFlight()).toBe(1);
    await runner.close();
  });

  it('close waits for the publish in progress and leaves the queued ones to the log', async () => {
    const { relay, calls } = fakeRelay();
    const published: number[] = [];
    const runner = createRelayRunner({
      relay,
      onPublished: (r) => published.push(r.seq),
      onFailure: () => undefined,
    });
    runner.forward(events(2));
    runner.forward(events(3));
    await Promise.resolve();
    await runner.close();
    expect(calls).toEqual(['forward']);
    expect(published).toEqual([2]);
    runner.forward(events(1));
    await settle();
    expect(calls).toEqual(['forward']);
  });

  it('after a failure, retries a catch-up with exponential backoff, and never throws to the poller', async () => {
    const { relay, calls, setDown } = fakeRelay();
    const t = manualTimer();
    const delays: number[] = [];
    let published = 0;
    const runner = createRelayRunner({
      relay,
      onPublished: () => published++,
      onFailure: (_e, ms) => delays.push(ms),
      retryBaseMs: 1_000,
      retryMaxMs: 3_000,
      timer: t.timer,
    });
    setDown(true);
    runner.forward(events(1));
    for (let failed = 1; failed <= 3; failed++) {
      // The retry is armed in the same turn the failure is reported.
      await until(() => delays.length === failed);
      t.fire();
    }
    await until(() => delays.length === 4);
    expect(delays).toEqual([1_000, 2_000, 3_000, 3_000]);
    setDown(false);
    t.fire();
    await until(() => published === 1);
    expect(calls).toEqual(['forward', 'catchUp', 'catchUp', 'catchUp', 'catchUp']);
    expect(t.pending).toHaveLength(0);
    await runner.close();
  });

  it('keeps one retry pending however many polls fail meanwhile, and close cancels it', async () => {
    const { relay, setDown } = fakeRelay();
    const t = manualTimer();
    let failures = 0;
    const runner = createRelayRunner({
      relay,
      onPublished: () => undefined,
      onFailure: () => failures++,
      timer: t.timer,
    });
    setDown(true);
    runner.forward(events(1));
    runner.forward(events(1));
    runner.forward(events(1));
    await until(() => failures === 3);
    expect(t.pending).toHaveLength(1);
    await runner.close();
    expect(t.pending).toHaveLength(0);
  });
});
