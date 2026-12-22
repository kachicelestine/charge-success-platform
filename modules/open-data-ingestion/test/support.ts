import { type Instant, unwrap } from '@csp/shared-kernel';
import {
  type EvseDescription,
  type EvseReport,
  evseKeyOf,
  FeedId,
  type Poll,
  type PollOutcome,
} from '../src/domain/feed-snapshot.ts';
import { toPublishedStatus } from '../src/domain/published-status.ts';

export const FEED = unwrap(FeedId.of('uk-test'));
export const T0 = Date.parse('2026-12-22T12:00:00.000Z');
export const MIN = 60_000;
export const at = (ms: number): Instant => ms as Instant;

export const RAPID: EvseDescription = { maxPowerKw: 150, accessHours: { kind: 'Always' } };

export const report = (
  key: string,
  rawStatus: string,
  reportedAt: number | null = T0 - 10 * MIN,
  description: EvseDescription = RAPID,
): EvseReport => ({
  evseKey: evseKeyOf('LOC', key),
  status: toPublishedStatus(rawStatus),
  reportedAt: reportedAt === null ? null : at(reportedAt),
  timestampProblem: reportedAt === null ? 'Missing' : null,
  description,
});

export const complete = (
  reports: readonly EvseReport[],
  extra: Partial<Omit<PollOutcome, 'kind'>> = {},
): PollOutcome => ({
  kind: 'Complete',
  reports,
  rejected: [],
  nonStandardEnvelope: null,
  ...extra,
});

export const poll = (polledAt: number, outcome: PollOutcome, durationMs = 1_000): Poll => ({
  polledAt: at(polledAt),
  durationMs,
  outcome,
});
