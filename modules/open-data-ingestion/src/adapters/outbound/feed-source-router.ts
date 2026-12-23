import type { FeedFormat, FeedSource } from '../../application/ports/feed-source.ts';

/** One source per format; each feed goes to the source that reads its format. */
export const routeByFormat = (sources: { readonly [K in FeedFormat['kind']]: FeedSource }): FeedSource => ({
  fetch: (feed) => sources[feed.format.kind].fetch(feed),
});
