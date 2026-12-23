import { createHmac } from 'node:crypto';
import type { FeedLabeler } from '../../application/ports/feed-labeler.ts';

/** A key shorter than this could be guessed; the composition root reads it as a secret of this length. */
export const MIN_LABEL_KEY_LENGTH = 32;

/**
 * Labels feeds `feed-` + the first 8 hex digits of HMAC-SHA256(key, feedId). With the key, labels
 * are stable from report to report; without it, the committed catalogue's IDs can't be matched to
 * them. There is no default key: a report made with a known key would not be anonymous.
 */
export const createHmacFeedLabeler = (key: string): FeedLabeler => {
  if (key.length < MIN_LABEL_KEY_LENGTH)
    throw new RangeError(`label key must be at least ${MIN_LABEL_KEY_LENGTH} characters`);
  return { label: (feedId) => `feed-${createHmac('sha256', key).update(feedId).digest('hex').slice(0, 8)}` };
};
