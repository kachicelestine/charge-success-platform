import type { Instant } from '@csp/shared-kernel';
import type { FeedEvent, FeedId } from '../../domain/feed-snapshot.ts';
import type { RawPage } from './feed-source.ts';

/** Where a page's body is stored: content-addressed, so a repeated body is stored once. */
export type ArchivedPage = {
  readonly url: string;
  readonly httpStatus: number;
  readonly notModified: boolean;
  /** The body was read by an earlier poll and used again by this one (see RawPage). */
  readonly reused?: true;
  readonly bytes: number;
  /** SHA-256 of the body, hex. The body can be read back from the archive by this. */
  readonly sha256: string;
};

/** Raw evidence: every body a poll received, so any result can be recomputed from the source. */
export interface RawArchive {
  save(feedId: FeedId, pages: readonly RawPage[]): Promise<readonly ArchivedPage[]>;
  read(feedId: FeedId, sha256: string): Promise<Uint8Array | null>;
}

/** Everything one poll produced. Stored whole or not at all. */
export type PollRecord = {
  readonly feedId: FeedId;
  readonly polledAt: Instant;
  readonly pages: readonly ArchivedPage[];
  readonly events: readonly FeedEvent[];
};

/**
 * The append-only log of poll records per feed. It is the source of truth for state: the
 * collector rebuilds each feed's snapshot by replaying its records at start-up.
 */
export interface FeedLog {
  /**
   * Every complete record of the feed, oldest first, streamed so a long run never has to fit in
   * memory. Reading never changes the log, so it is safe while an append is in progress: a record
   * still being written isn't a record yet.
   */
  read(feedId: FeedId): AsyncIterable<PollRecord>;
  /**
   * Cuts off a record a crash left half-written. Only the feed's writer calls it, once at start-up,
   * before its first append.
   */
  repair(feedId: FeedId): Promise<void>;
  append(record: PollRecord): Promise<void>;
}
