import type { Result } from '@csp/shared-kernel';
import type { FeedId, PollContent } from '../../domain/feed-snapshot.ts';

/** One operator's open-data feed, as the collector's catalogue declares it. */
export type FeedDefinition = {
  readonly id: FeedId;
  /** OCPI 2.2.1 Locations endpoint. Pagination follows the `Link: rel="next"` header. */
  readonly url: string;
  /** Time between polls. Never below the feed's own cache lifetime or rate limit. */
  readonly intervalSeconds: number;
  /** Pause between pages of this feed, when it needs more than the default to stay within its limits. */
  readonly pageDelayMs?: number;
};

/** A response body exactly as received, kept as evidence. */
export type RawPage = {
  readonly url: string;
  readonly httpStatus: number;
  /** True when the server answered 304 and the body is the copy from the previous poll. */
  readonly notModified: boolean;
  readonly body: Uint8Array;
};

/** Why a fetch stopped, on the first page or a later one. */
export type FetchProblem = {
  readonly kind: 'Network' | 'Timeout' | 'Http' | 'RateLimited' | 'TooLarge' | 'NotJson' | 'NotLocations';
  readonly detail: string;
  /** From a 429's or 503's Retry-After, when the server sent one. */
  readonly retryAfterMs: number | null;
};

export type FetchedFeed = {
  readonly pages: readonly RawPage[];
  readonly content: PollContent;
  /** Null when every page arrived; otherwise why the poll stopped early, Retry-After included. */
  readonly stoppedEarly: FetchProblem | null;
};

export type FetchFailure = FetchProblem & {
  /**
   * Whatever came back, error bodies included: a failure is evidence too. A body abandoned for
   * being over the page or poll cap was never read whole, so it is not here.
   */
  readonly pages: readonly RawPage[];
};

/** Fetches every page of a feed and translates it out of OCPI. The anti-corruption layer's edge. */
export interface FeedSource {
  fetch(feed: FeedDefinition): Promise<Result<FetchedFeed, FetchFailure>>;
}
