import type { Instant } from '@csp/shared-kernel';
import type { FeedSnapshot } from '../../domain/feed-snapshot.ts';
import { describeStatus } from '../../domain/published-status.ts';

/** UK regulation 7 assesses rapid charge points: 50 kW and above. */
export const RAPID_KW = 50;

export type FeedSummary = {
  readonly evses: number;
  /** EVSEs whose published rating is 50 kW or more. */
  readonly rapid: number;
  /** Count per published status; an unrecognised status is shown as `?<raw>`. */
  readonly byStatus: Readonly<Record<string, number>>;
  readonly polls: number;
  readonly lastPolledAt: Instant | null;
};

/** Aggregate counts for one feed, for the collector's metrics. Never per-site data. */
export const summariseFeed = (s: FeedSnapshot): FeedSummary => {
  const byStatus: Record<string, number> = {};
  let rapid = 0;
  for (const e of Object.values(s.evses)) {
    const key = describeStatus(e.status);
    byStatus[key] = (byStatus[key] ?? 0) + 1;
    const kw = (JSON.parse(e.description || '{}') as { maxPowerKw?: unknown }).maxPowerKw;
    if (typeof kw === 'number' && kw >= RAPID_KW) rapid++;
  }
  return {
    evses: Object.keys(s.evses).length,
    rapid,
    byStatus,
    polls: s.polls,
    lastPolledAt: s.lastPolledAt,
  };
};
