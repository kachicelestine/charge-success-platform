import type { FeedEvent, FeedId } from '../../domain/feed-snapshot.ts';
import type { FeedLog } from '../ports/feed-archive.ts';
import type {
  ObservationPublisher,
  PublishCheckpoint,
  PublishedUpTo,
} from '../ports/observation-publisher.ts';

export type RelayDeps = {
  readonly feedId: FeedId;
  readonly log: FeedLog;
  readonly publisher: ObservationPublisher;
  readonly checkpoint: PublishCheckpoint;
  /**
   * The newest seq the feed's writer has acknowledged (the poller's state). A fact beyond it may
   * still be undone by a failed append, so it isn't published until the writer has moved on.
   */
  readonly committedSeq: () => number;
  /** Facts per publish call; a first poll of a large feed holds thousands. */
  readonly batchSize?: number;
  /** Told when a checkpoint is set aside because it was written for another destination. */
  readonly onDestinationChanged?: (stale: PublishedUpTo, destination: string) => void;
};

export type RelaySummary = { readonly published: number; readonly seq: number };

export type ObservationRelay = {
  /** Publishes every acknowledged fact in the log beyond the checkpoint, oldest first. */
  catchUp(): Promise<RelaySummary>;
  /**
   * Publishes the facts of a poll that was just appended to the log. If anything before them is
   * unpublished (a failed publish, or this is the first call), it catches up from the log instead,
   * so facts always leave in order and none is skipped.
   */
  forward(events: readonly FeedEvent[]): Promise<RelaySummary>;
  /** The checkpoint as last read or written; null until the first call. */
  publishedSeq(): number | null;
};

/**
 * The poll log is the outbox: every fact is appended there first, and this relay publishes it
 * afterwards. Collection never waits for the broker. When the broker is away, facts wait in the
 * log and are caught up, in order, when it returns. Delivery is at least once; each fact's `seq`
 * (and the event id `<feedId>:<seq>`) lets consumers drop repeats and notice gaps.
 *
 * The checkpoint names the destination it was written for. If the destination is new (the topic
 * was deleted and created again), the relay publishes the whole log again rather than carry on
 * from a number that describes a topic that is gone.
 */
export const createObservationRelay = (deps: RelayDeps): ObservationRelay => {
  const batchSize = deps.batchSize ?? 1_000;
  let published: number | null = null;
  // The destination `published` counts for; null until the first call.
  let destination: string | null = null;
  // Until a catch-up has succeeded, the relay doesn't know whether the log holds unpublished facts.
  let behind = true;

  /** How far this destination has been published. Asks the destination every call: it can change. */
  const position = async (): Promise<number> => {
    const current = await deps.publisher.destination();
    if (published === null || destination !== current) {
      const saved = await deps.checkpoint.read(deps.feedId);
      if (saved !== null && saved.destination !== current) deps.onDestinationChanged?.(saved, current);
      published = saved !== null && saved.destination === current ? saved.seq : 0;
      destination = current;
      behind = true;
    }
    return published;
  };

  const send = async (events: readonly FeedEvent[], to: string): Promise<void> => {
    for (let i = 0; i < events.length; i += batchSize) {
      const batch = events.slice(i, i + batchSize);
      const last = batch[batch.length - 1];
      if (!last) continue;
      await deps.publisher.publish(batch);
      await deps.checkpoint.write(deps.feedId, { seq: last.seq, destination: to });
      published = last.seq;
    }
  };

  const catchUp = async (): Promise<RelaySummary> => {
    try {
      const from = await position();
      const to = destination ?? '';
      const upTo = deps.committedSeq();
      // A checkpoint past what the log acknowledges means the log lost facts it once had: stop, don't guess.
      if (upTo < from)
        throw new Error(`feed ${deps.feedId}: published up to seq ${from} but the log ends at seq ${upTo}`);
      let count = 0;
      let newest = 0;
      let pending: FeedEvent[] = [];
      read: for await (const r of deps.log.read(deps.feedId)) {
        for (const e of r.events) {
          if (e.seq > upTo) break read;
          newest = e.seq;
          if (e.seq > from) pending.push(e);
        }
        if (pending.length >= batchSize) {
          await send(pending, to);
          count += pending.length;
          pending = [];
        }
      }
      if (newest < upTo)
        throw new Error(
          `feed ${deps.feedId}: the log ends at seq ${newest}, before acknowledged seq ${upTo}`,
        );
      await send(pending, to);
      count += pending.length;
      behind = false;
      return { published: count, seq: published ?? from };
    } catch (e) {
      behind = true;
      throw e;
    }
  };

  return {
    catchUp,

    async forward(events) {
      let from: number;
      try {
        from = await position();
      } catch (e) {
        behind = true;
        throw e;
      }
      if (behind) return catchUp();
      const fresh = events.filter((e) => e.seq > from);
      if (fresh.length === 0) return { published: 0, seq: from };
      if (fresh[0]?.seq !== from + 1) return catchUp();
      try {
        await send(fresh, destination ?? '');
      } catch (e) {
        behind = true;
        throw e;
      }
      return { published: fresh.length, seq: published ?? from };
    },

    publishedSeq: () => published,
  };
};
