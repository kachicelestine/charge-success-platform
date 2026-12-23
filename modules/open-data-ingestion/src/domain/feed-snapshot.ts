import { type Brand, err, type Instant, ok, type Result } from '@csp/shared-kernel';
import { type PublishedStatus, samePublishedStatus } from './published-status.ts';

/**
 * FeedSnapshot — one aggregate per open-data feed: what the feed last said about each EVSE.
 *
 * It turns a poll (everything one fetch saw) into facts: an EVSE's published status changed, an
 * EVSE appeared with a new description, an EVSE vanished, the data broke a rule, the poll happened.
 * Written as a decider: `decide` is pure and only reads state; `evolve` folds facts into state, so
 * the state can always be rebuilt by replaying the facts (the collector stores facts, not state).
 *
 * Invariants:
 *  - Facts are numbered once, gap-free, per feed (`seq`); `evolve` ignores anything at or below the
 *    high-water mark, so a replayed log never applies a fact twice.
 *  - A status fact is emitted only when the published status changes, never on a repeat.
 *  - An EVSE vanishes only after a complete poll: a partial or failed poll proves nothing about
 *    what it didn't see.
 *  - A lasting data-quality issue is reported once, not once per poll: a missing timestamp once per
 *    EVSE (even if the EVSE vanishes and comes back); a non-standard status value, envelope or
 *    malformed record once per feed.
 *  - The schedule survives a restart: the log records each poll's outcome and any Retry-After, so
 *    the backoff and the server's requested wait are rebuilt with the rest of the state.
 */
export type FeedId = Brand<string, 'FeedId'>;
export type EvseKey = Brand<string, 'EvseKey'>;
export type InvalidFeedId = { readonly kind: 'InvalidFeedId'; readonly value: string };

export const FeedId = {
  of: (value: string): Result<FeedId, InvalidFeedId> =>
    /^[a-z0-9][a-z0-9-]{0,62}$/.test(value) ? ok(value as FeedId) : err({ kind: 'InvalidFeedId', value }),
} as const;

const escapeKeyPart = (part: string): string => part.replaceAll('%', '%25').replaceAll('/', '%2F');

/**
 * OCPI identifies an EVSE by its `uid` within a location; the pair is unique within one feed. The
 * key is `location/uid` with `%` and `/` escaped in each part, so two different pairs can never
 * share a key (`A/B` + `C` and `A` + `B/C` stay apart) and ordinary IDs read as they are.
 */
export const evseKeyOf = (locationId: string, evseUid: string): EvseKey =>
  `${escapeKeyPart(locationId)}/${escapeKeyPart(evseUid)}` as EvseKey;

/** Opening hours as the feed publishes them: UK regulation 7(5) assesses only these hours. */
export type AccessHours =
  | { readonly kind: 'Always' }
  | {
      readonly kind: 'Weekly';
      readonly periods: readonly { readonly weekday: number; readonly begin: string; readonly end: string }[];
    }
  | { readonly kind: 'NotPublished' };

/** The reference data a later report needs: rapid (50 kW and above) or not, and when it's open. */
export type EvseDescription = { readonly maxPowerKw: number | null; readonly accessHours: AccessHours };

/**
 * One EVSE as one poll saw it, already translated out of the feed's format (OCPI or DATEX II) by
 * an anti-corruption layer. The status is in the domain's vocabulary: the layer, which knows the
 * format's spelling, decides what is standard, so one format's value can't pass for another's.
 */
export type EvseReport = {
  readonly evseKey: EvseKey;
  readonly status: PublishedStatus;
  /** The feed's own timestamp for this EVSE's status; null when it is missing or unreadable. */
  readonly reportedAt: Instant | null;
  readonly timestampProblem: 'Missing' | 'Unparseable' | null;
  readonly description: EvseDescription;
};

/** A record the ACL could not translate, kept so the data-quality report can count it. */
export type RejectedRecord = { readonly ref: string; readonly reason: string };

export type PollContent = {
  readonly reports: readonly EvseReport[];
  readonly rejected: readonly RejectedRecord[];
  /** Null when the response used the OCPI envelope; otherwise what was different about it. */
  readonly nonStandardEnvelope: string | null;
};

export type PollOutcome =
  | ({ readonly kind: 'Complete' } & PollContent)
  | ({ readonly kind: 'Partial'; readonly failure: string } & PollContent)
  | {
      readonly kind: 'Failed';
      readonly failure: string;
      /** The request never left this machine's network (no DNS answer, no route): the server saw nothing. */
      readonly unreached?: true;
    };

export type Poll = {
  readonly polledAt: Instant;
  readonly durationMs: number;
  readonly outcome: PollOutcome;
  /** How long the server asked us to wait (Retry-After), when it said. */
  readonly retryAfterMs?: number;
};

export type DataQualityIssue =
  | { readonly kind: 'NonStandardStatus'; readonly raw: string }
  | { readonly kind: 'NonStandardEnvelope'; readonly detail: string }
  | { readonly kind: 'MissingTimestamp' }
  | { readonly kind: 'UnparseableTimestamp' }
  | { readonly kind: 'TimestampInFuture'; readonly reportedAt: Instant }
  | { readonly kind: 'TimestampWentBackwards'; readonly previous: Instant; readonly reportedAt: Instant }
  | {
      readonly kind: 'StatusChangedWithoutNewTimestamp';
      readonly from: PublishedStatus;
      readonly to: PublishedStatus;
      readonly reportedAt: Instant;
    }
  | { readonly kind: 'DuplicateEvse' }
  | { readonly kind: 'MalformedRecord'; readonly ref: string; readonly reason: string };

/** Freshness of one poll: how old the feed's own timestamps were when it was read. */
export type Freshness = {
  readonly medianAgeMinutes: number | null;
  readonly olderThanADay: number;
  readonly withoutTimestamp: number;
};

type Fact = { readonly feedId: FeedId; readonly seq: number; readonly polledAt: Instant };

export type FeedEvent =
  | (Fact & {
      readonly type: 'EvseStatusObserved';
      readonly evseKey: EvseKey;
      readonly status: PublishedStatus;
      readonly previous: PublishedStatus | null;
      readonly reportedAt: Instant | null;
    })
  | (Fact & {
      readonly type: 'EvseDescribed';
      readonly evseKey: EvseKey;
      readonly description: EvseDescription;
    })
  | (Fact & {
      readonly type: 'EvseVanished';
      readonly evseKey: EvseKey;
      readonly lastStatus: PublishedStatus;
    })
  | (Fact & {
      readonly type: 'DataQualityIssueFound';
      readonly evseKey: EvseKey | null;
      readonly issue: DataQualityIssue;
    })
  | (Fact & {
      readonly type: 'FeedPolled';
      readonly outcome: PollOutcome['kind'];
      readonly failure: string | null;
      readonly durationMs: number;
      readonly evses: number;
      readonly changed: number;
      readonly rejected: number;
      readonly freshness: Freshness | null;
      /** The server's Retry-After, so a restart keeps waiting. Absent from records logged before it was added. */
      readonly retryAfterMs: number | null;
      /** A failed poll whose request never left this machine's network. Absent otherwise, and from older records. */
      readonly unreached?: true;
    });

type EvseState = {
  readonly status: PublishedStatus;
  /** The feed's timestamp when the current status was first seen. */
  readonly reportedAt: Instant | null;
  /** Canonical form of the last description, to notice changes. */
  readonly description: string;
  /** Once-only issues already reported for this EVSE. */
  readonly flags: readonly string[];
};

export type FeedSnapshot = {
  readonly feedId: FeedId;
  readonly seq: number;
  readonly polls: number;
  readonly lastPolledAt: Instant | null;
  /** How the last poll went, so a restart resumes the same schedule. */
  readonly lastPollDurationMs: number;
  /**
   * Polls in a row that didn't complete; 0 after a complete poll. A failed poll that never reached
   * the server leaves it as it is: the server saw nothing, so there is nothing to back off from.
   */
  readonly consecutiveFailures: number;
  /** The Retry-After of the last poll, if the server sent one. */
  readonly retryAfterMs: number | null;
  readonly evses: Readonly<Record<string, EvseState>>;
  /** Once-only flags of EVSEs that vanished, kept so a returning EVSE isn't reported again. */
  readonly retiredFlags: Readonly<Record<string, readonly string[]>>;
  readonly feedFlags: readonly string[];
};

export type FeedPolicy = {
  /** A timestamp this far past the poll time is "in the future" (clocks are never perfectly in step). */
  readonly futureToleranceMs: number;
};
export const DEFAULT_FEED_POLICY: FeedPolicy = { futureToleranceMs: 5 * 60_000 };

export const emptyFeedSnapshot = (feedId: FeedId): FeedSnapshot => ({
  feedId,
  seq: 0,
  polls: 0,
  lastPolledAt: null,
  lastPollDurationMs: 0,
  consecutiveFailures: 0,
  retryAfterMs: null,
  evses: {},
  retiredFlags: {},
  feedFlags: [],
});

const canonical = (d: EvseDescription): string => {
  const hours =
    d.accessHours.kind === 'Weekly'
      ? {
          kind: 'Weekly',
          periods: [...d.accessHours.periods].sort(
            (a, b) => a.weekday - b.weekday || a.begin.localeCompare(b.begin) || a.end.localeCompare(b.end),
          ),
        }
      : d.accessHours;
  return JSON.stringify({ maxPowerKw: d.maxPowerKw, accessHours: hours });
};

/** Once-only key for issues that describe a lasting property rather than a single change. */
const flagOf = (issue: DataQualityIssue): string | null => {
  switch (issue.kind) {
    case 'NonStandardStatus':
      return `status:${issue.raw}`;
    case 'NonStandardEnvelope':
      return `envelope:${issue.detail}`;
    case 'MissingTimestamp':
      return 'timestamp:missing';
    case 'UnparseableTimestamp':
      return 'timestamp:unparseable';
    case 'TimestampInFuture':
      return 'timestamp:future';
    case 'DuplicateEvse':
      return 'duplicate';
    case 'MalformedRecord':
      return `malformed:${issue.ref}:${issue.reason}`;
    case 'TimestampWentBackwards':
    case 'StatusChangedWithoutNewTimestamp':
      return null;
  }
};

const freshnessOf = (polledAt: Instant, reports: readonly EvseReport[]): Freshness => {
  const ages: number[] = [];
  let withoutTimestamp = 0;
  for (const r of reports) {
    if (r.reportedAt === null) withoutTimestamp++;
    else ages.push(Math.max(0, polledAt - r.reportedAt));
  }
  ages.sort((a, b) => a - b);
  const mid = ages.length === 0 ? null : (ages[Math.floor((ages.length - 1) / 2)] ?? null);
  return {
    medianAgeMinutes: mid === null ? null : Math.round(mid / 60_000),
    olderThanADay: ages.filter((a) => a > 86_400_000).length,
    withoutTimestamp,
  };
};

/** A fact before it is numbered. Distributes over the union so each variant keeps its own fields. */
type Draft = FeedEvent extends infer E
  ? E extends FeedEvent
    ? Omit<E, 'feedId' | 'seq' | 'polledAt'>
    : never
  : never;

/** Pure: the facts one poll establishes, given what the feed said before. Never mutates `s`. */
export const decide = (
  s: FeedSnapshot,
  poll: Poll,
  policy: FeedPolicy = DEFAULT_FEED_POLICY,
): FeedEvent[] => {
  const drafts: Draft[] = [];
  const o = poll.outcome;
  const raised = new Set<string>();
  const feedIssue = (issue: DataQualityIssue): void => {
    const flag = flagOf(issue);
    if (flag !== null && (s.feedFlags.includes(flag) || raised.has(flag))) return;
    if (flag !== null) raised.add(flag);
    drafts.push({ type: 'DataQualityIssueFound', evseKey: null, issue });
  };

  let changed = 0;
  let evseCount = 0;
  if (o.kind !== 'Failed') {
    if (o.nonStandardEnvelope !== null)
      feedIssue({ kind: 'NonStandardEnvelope', detail: o.nonStandardEnvelope });
    for (const r of o.rejected) feedIssue({ kind: 'MalformedRecord', ref: r.ref, reason: r.reason });

    const seen = new Set<string>();
    const reports = [...o.reports].sort((a, b) =>
      a.evseKey < b.evseKey ? -1 : a.evseKey > b.evseKey ? 1 : 0,
    );
    for (const r of reports) {
      const before = s.evses[r.evseKey];
      // Flags outlive the EVSE: one that vanished and came back keeps what was already reported.
      const flags = before?.flags ?? s.retiredFlags[r.evseKey] ?? [];
      if (seen.has(r.evseKey)) {
        if (!flags.includes('duplicate') && !drafts.some((d) => isDuplicateFor(d, r.evseKey)))
          drafts.push({
            type: 'DataQualityIssueFound',
            evseKey: r.evseKey,
            issue: { kind: 'DuplicateEvse' },
          });
        continue;
      }
      seen.add(r.evseKey);
      evseCount++;
      const status = r.status;
      const statusChanged = before === undefined || !samePublishedStatus(before.status, status);
      if (statusChanged) {
        changed++;
        drafts.push({
          type: 'EvseStatusObserved',
          evseKey: r.evseKey,
          status,
          previous: before?.status ?? null,
          reportedAt: r.reportedAt,
        });
      }
      const description = canonical(r.description);
      if (before === undefined || before.description !== description)
        drafts.push({ type: 'EvseDescribed', evseKey: r.evseKey, description: r.description });

      const evseIssue = (issue: DataQualityIssue): void => {
        const flag = flagOf(issue);
        if (flag !== null && flags.includes(flag)) return;
        drafts.push({ type: 'DataQualityIssueFound', evseKey: r.evseKey, issue });
      };
      // A status vocabulary is a property of the feed, not of one EVSE: reported once per value.
      if (status.kind === 'Unrecognised') feedIssue({ kind: 'NonStandardStatus', raw: status.raw });
      if (r.timestampProblem === 'Missing') evseIssue({ kind: 'MissingTimestamp' });
      if (r.timestampProblem === 'Unparseable') evseIssue({ kind: 'UnparseableTimestamp' });
      if (r.reportedAt !== null && r.reportedAt > poll.polledAt + policy.futureToleranceMs)
        evseIssue({ kind: 'TimestampInFuture', reportedAt: r.reportedAt });
      if (statusChanged && before !== undefined && r.reportedAt !== null && before.reportedAt !== null) {
        if (r.reportedAt < before.reportedAt)
          evseIssue({
            kind: 'TimestampWentBackwards',
            previous: before.reportedAt,
            reportedAt: r.reportedAt,
          });
        else if (r.reportedAt === before.reportedAt)
          evseIssue({
            kind: 'StatusChangedWithoutNewTimestamp',
            from: before.status,
            to: status,
            reportedAt: r.reportedAt,
          });
      }
    }

    if (o.kind === 'Complete') {
      const gone = Object.keys(s.evses)
        .filter((k) => !seen.has(k))
        .sort();
      for (const k of gone) {
        const last = s.evses[k];
        if (last) drafts.push({ type: 'EvseVanished', evseKey: k as EvseKey, lastStatus: last.status });
      }
    }
  }

  drafts.push({
    type: 'FeedPolled',
    outcome: o.kind,
    failure: o.kind === 'Complete' ? null : o.failure,
    durationMs: poll.durationMs,
    evses: evseCount,
    changed,
    rejected: o.kind === 'Failed' ? 0 : o.rejected.length,
    freshness: o.kind === 'Failed' ? null : freshnessOf(poll.polledAt, o.reports),
    retryAfterMs: poll.retryAfterMs ?? null,
    ...(o.kind === 'Failed' && o.unreached === true ? { unreached: true as const } : {}),
  });

  return drafts.map(
    (d, i) => ({ ...d, feedId: s.feedId, seq: s.seq + i + 1, polledAt: poll.polledAt }) as FeedEvent,
  );
};

const isDuplicateFor = (d: Draft, key: EvseKey): boolean =>
  d.type === 'DataQualityIssueFound' && d.evseKey === key && d.issue.kind === 'DuplicateEvse';

/** Folds facts into state. Facts at or below the high-water mark are replays and change nothing. */
export const evolve = (s: FeedSnapshot, events: readonly FeedEvent[]): FeedSnapshot => {
  const evses: Record<string, EvseState> = { ...s.evses };
  const retiredFlags: Record<string, readonly string[]> = { ...s.retiredFlags };
  let feedFlags = s.feedFlags;
  let { seq, polls, lastPolledAt, lastPollDurationMs, consecutiveFailures, retryAfterMs } = s;
  for (const e of events) {
    if (e.feedId !== s.feedId || e.seq <= seq) continue;
    seq = e.seq;
    switch (e.type) {
      case 'EvseStatusObserved': {
        const before = evses[e.evseKey];
        if (before) evses[e.evseKey] = { ...before, status: e.status, reportedAt: e.reportedAt };
        else {
          evses[e.evseKey] = {
            status: e.status,
            reportedAt: e.reportedAt,
            description: '',
            flags: retiredFlags[e.evseKey] ?? [],
          };
          delete retiredFlags[e.evseKey];
        }
        break;
      }
      case 'EvseDescribed': {
        const before = evses[e.evseKey];
        if (before) evses[e.evseKey] = { ...before, description: canonical(e.description) };
        break;
      }
      case 'EvseVanished': {
        const flags = evses[e.evseKey]?.flags ?? [];
        if (flags.length > 0) retiredFlags[e.evseKey] = flags;
        delete evses[e.evseKey];
        break;
      }
      case 'DataQualityIssueFound': {
        const flag = flagOf(e.issue);
        if (flag === null) break;
        if (e.evseKey === null) {
          if (!feedFlags.includes(flag)) feedFlags = [...feedFlags, flag];
        } else {
          const before = evses[e.evseKey];
          if (before && !before.flags.includes(flag))
            evses[e.evseKey] = { ...before, flags: [...before.flags, flag] };
        }
        break;
      }
      case 'FeedPolled':
        polls++;
        lastPolledAt = e.polledAt;
        lastPollDurationMs = e.durationMs;
        consecutiveFailures =
          e.outcome === 'Complete' ? 0 : e.unreached === true ? consecutiveFailures : consecutiveFailures + 1;
        // Records written before Retry-After was logged have no field: they asked for no wait.
        retryAfterMs = e.retryAfterMs ?? null;
        break;
    }
  }
  return {
    feedId: s.feedId,
    seq,
    polls,
    lastPolledAt,
    lastPollDurationMs,
    consecutiveFailures,
    retryAfterMs,
    evses,
    retiredFlags,
    feedFlags,
  };
};

/** Decide and evolve in one step: the facts of a poll and the state after it. */
export const applyPoll = (
  s: FeedSnapshot,
  poll: Poll,
  policy: FeedPolicy = DEFAULT_FEED_POLICY,
): { readonly state: FeedSnapshot; readonly events: readonly FeedEvent[] } => {
  const events = decide(s, poll, policy);
  return { state: evolve(s, events), events };
};

/** Rebuilds a feed's state from its stored facts. */
export const replayFeed = (feedId: FeedId, events: readonly FeedEvent[]): FeedSnapshot =>
  evolve(emptyFeedSnapshot(feedId), events);
