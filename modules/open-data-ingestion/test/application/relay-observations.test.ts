import { describe, expect, it } from 'vitest';
import { InMemoryFeedLog } from '../../src/adapters/outbound/in-memory-archive.ts';
import {
  InMemoryObservationPublisher,
  InMemoryPublishCheckpoint,
} from '../../src/adapters/outbound/in-memory-relay.ts';
import { createObservationRelay } from '../../src/application/commands/relay-observations.ts';
import {
  applyPoll,
  emptyFeedSnapshot,
  type FeedEvent,
  type FeedSnapshot,
} from '../../src/domain/feed-snapshot.ts';
import { polledEvent } from '../adapters/feed-archive.contract.ts';
import { complete, FEED, MIN, poll, report, T0 } from '../support.ts';

/** A log written the way the poller writes it: one record per poll, facts numbered gap-free. */
const feedLog = () => {
  const log = new InMemoryFeedLog();
  let state: FeedSnapshot = emptyFeedSnapshot(FEED);
  let n = 0;
  const pollOnce = async (statuses: Record<string, string>): Promise<readonly FeedEvent[]> => {
    const at = T0 + n++ * 5 * MIN;
    const r = applyPoll(state, poll(at, complete(Object.entries(statuses).map(([k, s]) => report(k, s)))));
    state = r.state;
    await log.append({
      feedId: FEED,
      polledAt: poll(at, complete([])).polledAt,
      pages: [],
      events: r.events,
    });
    return r.events;
  };
  return { log, pollOnce, seq: () => state.seq };
};

const setup = (batchSize?: number) => {
  const f = feedLog();
  const publisher = new InMemoryObservationPublisher();
  const checkpoint = new InMemoryPublishCheckpoint();
  const changes: [number, string][] = [];
  const make = () =>
    createObservationRelay({
      feedId: FEED,
      log: f.log,
      publisher,
      checkpoint,
      committedSeq: f.seq,
      onDestinationChanged: (stale, destination) => changes.push([stale.seq, destination]),
      ...(batchSize === undefined ? {} : { batchSize }),
    });
  return { ...f, publisher, checkpoint, changes, relay: make(), make };
};
const seqs = (events: readonly FeedEvent[]) => events.map((e) => e.seq);
const oneTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe('relay facts from the poll log', () => {
  it('catches up on everything in the log, in order, and records how far it got', async () => {
    const { relay, pollOnce, publisher, checkpoint, seq } = setup();
    await pollOnce({ A: 'AVAILABLE', B: 'CHARGING' });
    await pollOnce({ A: 'CHARGING', B: 'CHARGING' });
    expect(await relay.catchUp()).toEqual({ published: seq(), seq: seq() });
    expect(seqs(publisher.sent)).toEqual(oneTo(seq()));
    expect(checkpoint.saved.get(FEED)?.seq).toBe(seq());
    expect(await relay.catchUp()).toEqual({ published: 0, seq: seq() });
  });

  it('forwards a new poll without reading the log again', async () => {
    const { relay, pollOnce, publisher, seq } = setup();
    await pollOnce({ A: 'AVAILABLE' });
    await relay.catchUp();
    const events = await pollOnce({ A: 'OUTOFORDER' });
    expect(await relay.forward(events)).toEqual({ published: events.length, seq: seq() });
    expect(seqs(publisher.sent)).toEqual(oneTo(seq()));
  });

  it('a first forward, or one after a gap, catches up from the log instead', async () => {
    const { relay, pollOnce, publisher, seq } = setup();
    await pollOnce({ A: 'AVAILABLE' });
    const second = await pollOnce({ A: 'CHARGING' });
    // The first poll's facts were never published: forwarding only the second's would skip them.
    await relay.forward(second);
    expect(seqs(publisher.sent)).toEqual(oneTo(seq()));
  });

  it('while the broker is down, facts wait in the log; when it returns they leave in order, none skipped', async () => {
    const { relay, pollOnce, publisher, seq } = setup();
    await pollOnce({ A: 'AVAILABLE' });
    await relay.catchUp();
    publisher.down = true;
    await expect(relay.forward(await pollOnce({ A: 'CHARGING' }))).rejects.toThrow('broker unavailable');
    await expect(relay.forward(await pollOnce({ A: 'AVAILABLE' }))).rejects.toThrow('broker unavailable');
    expect(relay.publishedSeq()).toBeLessThan(seq());
    publisher.down = false;
    await relay.forward(await pollOnce({ A: 'BLOCKED' }));
    expect(seqs(publisher.sent)).toEqual(oneTo(seq()));
  });

  it('a crash between a publish and its checkpoint re-sends facts, and never skips one', async () => {
    const { pollOnce, publisher, checkpoint, make, seq } = setup();
    await pollOnce({ A: 'AVAILABLE', B: 'AVAILABLE' });
    const relay = make();
    const write = checkpoint.write.bind(checkpoint);
    checkpoint.write = async () => {
      throw new Error('crash');
    };
    await expect(relay.catchUp()).rejects.toThrow('crash');
    checkpoint.write = write;
    await make().catchUp();
    const delivered = seqs(publisher.sent);
    expect(new Set(delivered)).toEqual(new Set(oneTo(seq())));
    expect(delivered.length).toBeGreaterThan(seq());
  });

  it('publishes in batches and resumes from the last acknowledged batch', async () => {
    const { pollOnce, publisher, checkpoint, make, seq } = setup(2);
    await pollOnce({ A: 'AVAILABLE', B: 'CHARGING', C: 'BLOCKED' });
    const relay = make();
    let calls = 0;
    const publish = publisher.publish.bind(publisher);
    publisher.publish = async (events) => {
      if (++calls === 3) throw new Error('broker unavailable');
      await publish(events);
    };
    await expect(relay.catchUp()).rejects.toThrow();
    expect(checkpoint.saved.get(FEED)?.seq).toBe(4);
    publisher.publish = publish;
    await relay.catchUp();
    expect(seqs(publisher.sent)).toEqual(oneTo(seq()));
  });

  it('never publishes a fact the writer has not acknowledged: its append may still be undone', async () => {
    const { relay, pollOnce, log, publisher, seq } = setup();
    await pollOnce({ A: 'AVAILABLE' });
    const acknowledged = seq();
    // A line on disk whose append hasn't returned (its fsync may yet fail and cut it off).
    const unacknowledged = polledEvent(acknowledged + 1, T0 + 5 * MIN);
    await log.append({
      feedId: FEED,
      polledAt: unacknowledged.polledAt,
      pages: [],
      events: [unacknowledged],
    });
    expect(await relay.catchUp()).toEqual({ published: acknowledged, seq: acknowledged });
    expect(seqs(publisher.sent)).toEqual(oneTo(acknowledged));
  });

  it('refuses a log that ends before the seq its writer acknowledged', async () => {
    const f = feedLog();
    await f.pollOnce({ A: 'AVAILABLE' });
    const relay = createObservationRelay({
      feedId: FEED,
      log: f.log,
      publisher: new InMemoryObservationPublisher(),
      checkpoint: new InMemoryPublishCheckpoint(),
      committedSeq: () => f.seq() + 5,
    });
    await expect(relay.catchUp()).rejects.toThrow(/the log ends at seq 3, before acknowledged seq 8/);
  });

  it('a topic created again (a reset broker) gets the whole log again, not only what follows', async () => {
    const { relay, pollOnce, publisher, checkpoint, changes, seq } = setup();
    await pollOnce({ A: 'AVAILABLE' });
    await relay.catchUp();
    const before = seq();
    publisher.incarnation = 'memory#2';
    publisher.sent.length = 0;
    await relay.forward(await pollOnce({ A: 'CHARGING' }));
    expect(seqs(publisher.sent)).toEqual(oneTo(seq()));
    expect(changes).toEqual([[before, 'memory#2']]);
    expect(checkpoint.saved.get(FEED)).toEqual({ seq: seq(), destination: 'memory#2' });
  });

  it('after a restart, a checkpoint written for another topic is set aside and reported', async () => {
    const { pollOnce, publisher, changes, make, seq } = setup();
    await pollOnce({ A: 'AVAILABLE' });
    await make().catchUp();
    publisher.incarnation = 'memory#2';
    publisher.sent.length = 0;
    expect(await make().catchUp()).toEqual({ published: seq(), seq: seq() });
    expect(changes).toEqual([[seq(), 'memory#2']]);
    expect(seqs(publisher.sent)).toEqual(oneTo(seq()));
  });

  it('refuses a checkpoint past the end of the log', async () => {
    const { relay, pollOnce, checkpoint } = setup();
    await pollOnce({ A: 'AVAILABLE' });
    checkpoint.saved.set(FEED, { seq: 999, destination: 'memory#1' });
    await expect(relay.catchUp()).rejects.toThrow(/published up to seq 999 but the log ends at seq 3/);
  });
});
