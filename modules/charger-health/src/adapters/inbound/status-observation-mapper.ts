import type { PublishedStatusV1, StatusObservationV1 } from '@csp/event-contracts';
import { Instant } from '@csp/shared-kernel';
import type { PublishedObservation } from '../../domain/feed-timeline.ts';
import type { PublishedStatus } from '../../domain/published-status.ts';

export type MappedObservation = { readonly feedId: string; readonly observation: PublishedObservation };

const statusOf = (s: PublishedStatusV1): PublishedStatus =>
  s.kind === 'Ocpi' ? { kind: 'Ocpi', status: s.status } : { kind: 'Unrecognised', raw: s.raw };

/** Integration event → domain observation. Null when the fact's time can't be read. */
export const toPublishedObservation = (v: StatusObservationV1): MappedObservation | null => {
  const at = Instant.parse(v.polledAt);
  if (!at.ok) return null;
  const base = { seq: v.seq, at: at.value };
  const observation = ((): PublishedObservation => {
    switch (v.type) {
      case 'EvseStatusObserved':
        return { ...base, kind: 'StatusPublished', evseKey: v.evseKey, status: statusOf(v.status) };
      case 'EvseDescribed':
        return {
          ...base,
          kind: 'EvseDescribed',
          evseKey: v.evseKey,
          description: {
            maxPowerKw: v.maxPowerKw,
            accessHours:
              v.accessHours.kind === 'Weekly'
                ? { kind: 'Weekly', periods: v.accessHours.periods.map((p) => ({ ...p })) }
                : { kind: v.accessHours.kind },
          },
        };
      case 'EvseVanished':
        return { ...base, kind: 'EvseWithdrawn', evseKey: v.evseKey };
      case 'FeedPolled':
        return { ...base, kind: 'FeedRead', complete: v.outcome === 'Complete' };
      case 'DataQualityIssueFound':
        return { ...base, kind: 'Noted' };
    }
  })();
  return { feedId: v.feedId, observation };
};

const KNOWN_TYPES = new Set([
  'EvseStatusObserved',
  'EvseDescribed',
  'EvseVanished',
  'DataQualityIssueFound',
  'FeedPolled',
]);

/**
 * The contract tells consumers to ignore `type` values they don't know. Such a fact still takes its
 * place in the feed's sequence, so it becomes `Noted`: skipping it would look like a lost fact.
 * Only a readable envelope qualifies; anything else is invalid.
 */
export const toNotedObservation = (json: unknown): MappedObservation | null => {
  if (typeof json !== 'object' || json === null) return null;
  const { type, feedId, seq, polledAt } = json as {
    readonly type?: unknown;
    readonly feedId?: unknown;
    readonly seq?: unknown;
    readonly polledAt?: unknown;
  };
  if (typeof type !== 'string' || KNOWN_TYPES.has(type)) return null;
  if (typeof feedId !== 'string' || feedId === '') return null;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
  if (typeof polledAt !== 'string') return null;
  const at = Instant.parse(polledAt);
  return at.ok ? { feedId, observation: { seq, at: at.value, kind: 'Noted' } } : null;
};
