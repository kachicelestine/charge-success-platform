import type { DataQualityIssueV1, PublishedStatusV1, StatusObservationV1 } from '@csp/event-contracts';
import type { EventProducer } from '@csp/platform';
import { Instant } from '@csp/shared-kernel';
import type { ObservationPublisher } from '../../application/ports/observation-publisher.ts';
import type { DataQualityIssue, FeedEvent } from '../../domain/feed-snapshot.ts';
import type { PublishedStatus } from '../../domain/published-status.ts';

export const STATUS_OBSERVATIONS_TOPIC = 'status-observations.v1';

const iso = (t: Instant): string => Instant.toIso(t);

const statusOf = (s: PublishedStatus): PublishedStatusV1 =>
  s.kind === 'Ocpi' ? { kind: 'Ocpi', status: s.status } : { kind: 'Unrecognised', raw: s.raw };

const issueOf = (i: DataQualityIssue): DataQualityIssueV1 => {
  switch (i.kind) {
    case 'NonStandardStatus':
      return { kind: i.kind, raw: i.raw };
    case 'NonStandardEnvelope':
      return { kind: i.kind, detail: i.detail };
    case 'MissingTimestamp':
    case 'UnparseableTimestamp':
    case 'DuplicateEvse':
      return { kind: i.kind };
    case 'TimestampInFuture':
      return { kind: i.kind, reportedAt: iso(i.reportedAt) };
    case 'TimestampWentBackwards':
      return { kind: i.kind, previous: iso(i.previous), reportedAt: iso(i.reportedAt) };
    case 'StatusChangedWithoutNewTimestamp':
      return { kind: i.kind, from: statusOf(i.from), to: statusOf(i.to), reportedAt: iso(i.reportedAt) };
    case 'MalformedRecord':
      return { kind: i.kind, ref: i.ref, reason: i.reason };
  }
};

/** Domain fact → integration event. Internal refactors of the decider never reach consumers through here. */
export const toStatusObservation = (e: FeedEvent): StatusObservationV1 => {
  const base = { id: `${e.feedId}:${e.seq}`, feedId: e.feedId, seq: e.seq, polledAt: iso(e.polledAt) };
  switch (e.type) {
    case 'EvseStatusObserved':
      return {
        ...base,
        type: e.type,
        evseKey: e.evseKey,
        status: statusOf(e.status),
        ...(e.previous === null ? {} : { previous: statusOf(e.previous) }),
        reportedAt: e.reportedAt === null ? null : iso(e.reportedAt),
      };
    case 'EvseDescribed':
      return {
        ...base,
        type: e.type,
        evseKey: e.evseKey,
        maxPowerKw: e.description.maxPowerKw,
        accessHours:
          e.description.accessHours.kind === 'Weekly'
            ? { kind: 'Weekly', periods: e.description.accessHours.periods.map((p) => ({ ...p })) }
            : { kind: e.description.accessHours.kind },
      };
    case 'EvseVanished':
      return { ...base, type: e.type, evseKey: e.evseKey, lastStatus: statusOf(e.lastStatus) };
    case 'DataQualityIssueFound':
      return { ...base, type: e.type, evseKey: e.evseKey, issue: issueOf(e.issue) };
    case 'FeedPolled':
      return {
        ...base,
        type: e.type,
        outcome: e.outcome,
        failure: e.failure,
        durationMs: e.durationMs,
        evses: e.evses,
        changed: e.changed,
        rejected: e.rejected,
        // Records logged before Retry-After was recorded have no field.
        retryAfterMs: e.retryAfterMs ?? null,
        ...(e.freshness === null ? {} : { freshness: { ...e.freshness } }),
      };
  }
};

/**
 * Publishes facts to `status-observations.v1`, keyed by feed so one feed's facts stay in order.
 * The producer is created on first use and again after a failure, so a broker that isn't up yet
 * costs a retry, never a crash.
 */
export type KafkaObservationPublisherDeps = {
  readonly producer: () => Promise<EventProducer>;
  /** The topic's id, creating the topic if it is missing; a topic created again gets a new id. */
  readonly topicId: () => Promise<string>;
  readonly topic?: string;
};

export const createKafkaObservationPublisher = ({
  producer,
  topicId,
  topic = STATUS_OBSERVATIONS_TOPIC,
}: KafkaObservationPublisherDeps): ObservationPublisher => ({
  destination: async () => `${topic}#${await topicId()}`,
  async publish(events) {
    if (events.length === 0) return;
    const p = await producer();
    await p.send(
      events.map((e) => ({ topic, key: e.feedId, value: JSON.stringify(toStatusObservation(e)) })),
    );
  },
});
