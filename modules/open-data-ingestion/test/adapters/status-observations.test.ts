import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContractValidator, DATA_QUALITY_ISSUE_KINDS, OCPI_EVSE_STATUSES } from '@csp/event-contracts';
import type { EventProducer, OutgoingRecord } from '@csp/platform';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createFilePublishCheckpoint,
  PublishCheckpointCorrupted,
} from '../../src/adapters/outbound/file-publish-checkpoint.ts';
import {
  createKafkaObservationPublisher,
  toStatusObservation,
} from '../../src/adapters/outbound/status-observations.ts';
import {
  applyPoll,
  type DataQualityIssue,
  emptyFeedSnapshot,
  type FeedEvent,
  type PollOutcome,
} from '../../src/domain/feed-snapshot.ts';
import { toPublishedStatus } from '../../src/domain/published-status.ts';
import { at, complete, FEED, MIN, poll, report, T0 } from '../support.ts';

const contract = createContractValidator();

/** A run of polls that produces every kind of fact the decider has. */
const realisticFacts = (): FeedEvent[] => {
  const partial: PollOutcome = {
    kind: 'Partial',
    failure: 'RateLimited: HTTP 429',
    reports: [report('A', 'CHARGING')],
    rejected: [],
    nonStandardEnvelope: null,
  };
  const polls = [
    poll(
      T0,
      complete(
        [
          report('A', 'AVAILABLE'),
          report('B', 'WORKING', null),
          report('C', 'CHARGING', T0 + 60 * MIN),
          report('D', 'AVAILABLE'),
          report('D', 'AVAILABLE'),
        ],
        {
          nonStandardEnvelope: 'bare array, no OCPI envelope',
          rejected: [{ ref: '#9', reason: 'evse has no uid' }],
        },
      ),
    ),
    { ...poll(T0 + 5 * MIN, partial), retryAfterMs: 3_600_000 },
    poll(T0 + 70 * MIN, { kind: 'Failed', failure: 'Timeout: no response' }),
    poll(
      T0 + 80 * MIN,
      complete([report('A', 'CHARGING', T0 - 20 * MIN), report('C', 'OUTOFORDER', T0 + 60 * MIN)]),
    ),
  ];
  let state = emptyFeedSnapshot(FEED);
  const events: FeedEvent[] = [];
  for (const p of polls) {
    const r = applyPoll(state, p);
    state = r.state;
    events.push(...r.events);
  }
  return events;
};

describe('status-observations.v1 mapping', () => {
  it('every fact the decider produces is a valid status-observations.v1 event', () => {
    const events = realisticFacts();
    expect(new Set(events.map((e) => e.type))).toEqual(
      new Set(['EvseStatusObserved', 'EvseDescribed', 'EvseVanished', 'DataQualityIssueFound', 'FeedPolled']),
    );
    for (const e of events) {
      const o = toStatusObservation(e);
      expect(contract.check('status-observations.v1', o)).toMatchObject({ ok: true });
      expect(o).toMatchObject({ id: `${FEED}:${e.seq}`, feedId: FEED, seq: e.seq, type: e.type });
    }
  });

  it('maps every data-quality issue kind, and the contract lists exactly the kinds the domain has', () => {
    const t = at(T0);
    const issues: DataQualityIssue[] = [
      { kind: 'NonStandardStatus', raw: 'WORKING' },
      { kind: 'NonStandardEnvelope', detail: 'bare array' },
      { kind: 'MissingTimestamp' },
      { kind: 'UnparseableTimestamp' },
      { kind: 'TimestampInFuture', reportedAt: t },
      { kind: 'TimestampWentBackwards', previous: t, reportedAt: t },
      {
        kind: 'StatusChangedWithoutNewTimestamp',
        from: { kind: 'Ocpi', status: 'Available' },
        to: { kind: 'Unrecognised', raw: 'FAULTED' },
        reportedAt: t,
      },
      { kind: 'DuplicateEvse' },
      { kind: 'MalformedRecord', ref: '#1', reason: 'evse has no uid' },
    ];
    expect(issues.map((i) => i.kind).sort()).toEqual([...DATA_QUALITY_ISSUE_KINDS].sort());
    issues.forEach((issue, i) => {
      const e: FeedEvent = {
        type: 'DataQualityIssueFound',
        feedId: FEED,
        seq: i + 1,
        polledAt: t,
        evseKey: null,
        issue,
      };
      expect(contract.check('status-observations.v1', toStatusObservation(e))).toMatchObject({ ok: true });
    });
  });

  it('the contract lists exactly the OCPI statuses the domain recognises', () => {
    const raw = [
      'AVAILABLE',
      'BLOCKED',
      'CHARGING',
      'INOPERATIVE',
      'OUTOFORDER',
      'PLANNED',
      'REMOVED',
      'RESERVED',
      'UNKNOWN',
    ];
    const mapped = raw.map((r) => toPublishedStatus(r));
    expect(mapped.map((s) => (s.kind === 'Ocpi' ? s.status : s.raw)).sort()).toEqual(
      [...OCPI_EVSE_STATUSES].sort(),
    );
  });

  it('a poll logged before Retry-After was recorded maps to no wait', () => {
    const polled = realisticFacts().find((e) => e.type === 'FeedPolled');
    if (polled?.type !== 'FeedPolled') throw new Error('no FeedPolled');
    const { retryAfterMs: _gone, ...legacy } = polled;
    expect(toStatusObservation(legacy as FeedEvent)).toMatchObject({ retryAfterMs: null });
  });
});

describe('Kafka observation publisher', () => {
  it('sends each fact keyed by its feed, creating the producer only when there is something to send', async () => {
    const sent: OutgoingRecord[] = [];
    let created = 0;
    const producer: EventProducer = {
      send: async (records) => {
        sent.push(...records);
      },
      close: async () => undefined,
    };
    const publisher = createKafkaObservationPublisher({
      producer: async () => {
        created++;
        return producer;
      },
      topicId: async () => 'AAAAAAAAAAAAAAAAAAAAAA',
    });
    expect(await publisher.destination()).toBe('status-observations.v1#AAAAAAAAAAAAAAAAAAAAAA');
    await publisher.publish([]);
    expect(created).toBe(0);
    const events = realisticFacts().slice(0, 3);
    await publisher.publish(events);
    expect(sent.map((r) => [r.topic, r.key])).toEqual(events.map(() => ['status-observations.v1', FEED]));
    expect(JSON.parse(sent[0]?.value ?? '{}')).toMatchObject({ id: `${FEED}:1`, seq: 1 });
  });
});

describe('file publish checkpoint', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  const tempDir = async () => {
    const d = await mkdtemp(join(tmpdir(), 'csp-checkpoint-'));
    dirs.push(d);
    return d;
  };

  it('starts empty, keeps what was written, and survives a new process', async () => {
    const d = await tempDir();
    const c = createFilePublishCheckpoint(d);
    expect(await c.read(FEED)).toBeNull();
    await c.write(FEED, { seq: 42, destination: 'status-observations.v1#a' });
    await c.write(FEED, { seq: 43, destination: 'status-observations.v1#a' });
    expect(await createFilePublishCheckpoint(d).read(FEED)).toEqual({
      seq: 43,
      destination: 'status-observations.v1#a',
    });
  });

  it('refuses a checkpoint it cannot read rather than guessing', async () => {
    const d = await tempDir();
    const c = createFilePublishCheckpoint(d);
    await c.write(FEED, { seq: 1, destination: 'status-observations.v1#a' });
    await writeFile(join(d, 'published', `${FEED}.json`), '{"v":1,"seq":-5,"destination":"x"}');
    await expect(c.read(FEED)).rejects.toBeInstanceOf(PublishCheckpointCorrupted);
    await writeFile(join(d, 'published', `${FEED}.json`), '{"v":1,"seq":5}');
    await expect(c.read(FEED)).rejects.toBeInstanceOf(PublishCheckpointCorrupted);
    await writeFile(join(d, 'published', `${FEED}.json`), 'nope');
    await expect(c.read(FEED)).rejects.toBeInstanceOf(PublishCheckpointCorrupted);
  });
});
