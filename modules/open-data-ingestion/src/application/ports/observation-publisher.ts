import type { FeedEvent, FeedId } from '../../domain/feed-snapshot.ts';

/**
 * Sends a feed's facts on as the integration event `status-observations.v1`. Resolves only once the
 * broker has acknowledged every fact; a rejection means none can be assumed delivered.
 */
export interface ObservationPublisher {
  /**
   * Where facts go now, down to its incarnation: a Kafka topic that is deleted and created again
   * (a reset broker) gets a new id. A checkpoint written for another destination says nothing about
   * this one.
   */
  destination(): Promise<string>;
  publish(events: readonly FeedEvent[]): Promise<void>;
}

/** How far a feed has been published, and to which destination. */
export type PublishedUpTo = { readonly seq: number; readonly destination: string };

/**
 * The highest fact number already published, per feed. Written after the publish it records, so a
 * crash in between re-sends facts (at least once) and never skips one.
 */
export interface PublishCheckpoint {
  /** null for a feed that has never been published. */
  read(feedId: FeedId): Promise<PublishedUpTo | null>;
  write(feedId: FeedId, upTo: PublishedUpTo): Promise<void>;
}
