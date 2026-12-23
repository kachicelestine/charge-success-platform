/**
 * Turns a feed ID into the label a published report shows (ADR 0014, decision 5). The same feed gets
 * the same label in every report made with the same key, so reports can be compared; without the
 * key, a label can't be traced back to a feed.
 */
export interface FeedLabeler {
  label(feedId: string): string;
}
