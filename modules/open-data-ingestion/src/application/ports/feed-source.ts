import type { Result } from '@csp/shared-kernel';
import type { FeedId, PollContent } from '../../domain/feed-snapshot.ts';

/** How a feed publishes, and so which anti-corruption layer reads it. */
export type FeedFormat =
  /** OCPI 2.2.1 Locations, as the UK regulations require. Pagination follows `Link: rel="next"`. */
  | { readonly kind: 'OcpiLocations' }
  /**
   * DATEX II 3.7, AFIR Energy Infrastructure profile, JSON encoding, as an EU national access point
   * publishes it: statuses in one document, the static table (power, opening hours) in another.
   */
  | {
      readonly kind: 'DatexAfir';
      /** The EnergyInfrastructureTablePublication matching the status URL's filter. */
      readonly tableUrl: string;
      /** The table changes slowly; polls in between reuse the last one read (ADR 0017). */
      readonly tableRefreshSeconds: number;
    };

/** One open-data feed, as the collector's catalogue declares it. */
export type FeedDefinition = {
  readonly id: FeedId;
  readonly format: FeedFormat;
  /** Where the statuses are read: the OCPI Locations endpoint, or the DATEX II status publication. */
  readonly url: string;
  /** Time between polls. Never below the feed's own cache lifetime or rate limit. */
  readonly intervalSeconds: number;
  /** Pause between pages of this feed, when it needs more than the default to stay within its limits. */
  readonly pageDelayMs?: number;
  /**
   * A request header the publisher asks clients to name themselves in (one access point asks for
   * `Digitraffic-User`). It carries the same generic name as the User-Agent, never a person.
   */
  readonly clientNameHeader?: string;
};

/** A response body exactly as received, kept as evidence. */
export type RawPage = {
  readonly url: string;
  readonly httpStatus: number;
  /** True when the server answered 304 and the body is the copy from the previous poll. */
  readonly notModified: boolean;
  /**
   * True when this poll did not request the body at all: a slow-changing document read by an
   * earlier poll and used again, listed so the poll's facts can be recomputed from what it used.
   */
  readonly reused?: true;
  readonly body: Uint8Array;
};

/** Why a fetch stopped, on the first page or a later one. */
export type FetchProblem = {
  readonly kind: /** The request never left this machine's network: no DNS answer, or no route out. */
    | 'Unreachable'
    | 'Network'
    | 'Timeout'
    | 'Http'
    | 'RateLimited'
    | 'TooLarge'
    | 'NotJson'
    /** Not an OCPI Locations response. */
    | 'NotLocations'
    /** Not a DATEX II AFIR energy infrastructure publication. */
    | 'NotDatex'
    /** The publisher itself said the document is incomplete. */
    | 'Incomplete';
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

/** Fetches what a feed publishes and translates it out of the feed's format. The anti-corruption layer's edge. */
export interface FeedSource {
  fetch(feed: FeedDefinition): Promise<Result<FetchedFeed, FetchFailure>>;
}
