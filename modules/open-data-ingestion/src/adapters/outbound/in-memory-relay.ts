import type {
  ObservationPublisher,
  PublishCheckpoint,
  PublishedUpTo,
} from '../../application/ports/observation-publisher.ts';
import type { FeedEvent, FeedId } from '../../domain/feed-snapshot.ts';

/** In-memory fakes of the relay's ports, for use-case tests. */
export class InMemoryObservationPublisher implements ObservationPublisher {
  readonly sent: FeedEvent[] = [];
  /** Publishes fail while this is set: a broker that is down. */
  down = false;
  /** Change it to model a topic deleted and created again. */
  incarnation = 'memory#1';
  async destination(): Promise<string> {
    if (this.down) throw new Error('broker unavailable');
    return this.incarnation;
  }
  async publish(events: readonly FeedEvent[]): Promise<void> {
    if (this.down) throw new Error('broker unavailable');
    this.sent.push(...structuredClone([...events]));
  }
}

export class InMemoryPublishCheckpoint implements PublishCheckpoint {
  readonly saved = new Map<FeedId, PublishedUpTo>();
  async read(feedId: FeedId): Promise<PublishedUpTo | null> {
    return this.saved.get(feedId) ?? null;
  }
  async write(feedId: FeedId, upTo: PublishedUpTo): Promise<void> {
    this.saved.set(feedId, upTo);
  }
}
