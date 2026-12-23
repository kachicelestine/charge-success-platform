import type { Instant } from '@csp/shared-kernel';
import {
  type EvseDescription,
  type PublishedStatus,
  sameDescription,
  samePublishedStatus,
} from './published-status.ts';

/**
 * FeedTimeline: one aggregate per open-data feed. It turns the feed's facts (status-observations.v1,
 * gap-free `seq`) into status time: for every EVSE, segments of time in one published status, and
 * for the feed, segments of time the collector actually saw it (coverage). The rules are the spec
 * `docs/specs/status-time.md`; the version in force is `STATUS_TIME_POLICY_V1`.
 *
 * Invariants:
 *  - Each fact is applied at most once (`lastSeq`); a jump in `seq` is counted in `gaps`, never hidden.
 *  - Time never runs backwards: a fact stamped before the clock applies at the clock.
 *  - An EVSE's segments never overlap and are never empty; one change closes the open segment.
 *  - Coverage segments never overlap; each starts at a complete read and lasts at most `carryMs`
 *    past the last complete read.
 *  - Nothing is decided beyond `clock`, the newest fact's time: status time is settled up to it.
 */
export type StatusTimePolicy = {
  readonly version: string;
  /** How long a complete read vouches for a feed: past this, time is unobserved until the next one. */
  readonly carryMs: number;
};

/** Thirty minutes: twice the longest polling interval in the catalogues (15 minutes). */
export const STATUS_TIME_POLICY_V1: StatusTimePolicy = { version: 'status-time@v1', carryMs: 30 * 60_000 };

/** One fact of a feed, translated from status-observations.v1 by the inbound adapter. */
export type PublishedObservation = { readonly seq: number; readonly at: Instant } & (
  | { readonly kind: 'StatusPublished'; readonly evseKey: string; readonly status: PublishedStatus }
  | { readonly kind: 'EvseDescribed'; readonly evseKey: string; readonly description: EvseDescription }
  | { readonly kind: 'EvseWithdrawn'; readonly evseKey: string }
  /** A poll: only a complete one vouches for every EVSE the feed publishes. */
  | { readonly kind: 'FeedRead'; readonly complete: boolean }
  /** A fact that changes no status time: a data-quality issue, or a type this version doesn't know. */
  | { readonly kind: 'Noted' }
);

/** An EVSE's current, still-open segment. */
export type OpenSegment = {
  readonly status: PublishedStatus;
  readonly description: EvseDescription | null;
  readonly since: Instant;
};

/** A closed period of one EVSE in one published status and description. */
export type StatusSegment = {
  readonly evseKey: string;
  readonly from: Instant;
  readonly to: Instant;
  readonly status: PublishedStatus;
  readonly description: EvseDescription | null;
};

/** A closed period in which the collector saw the feed: a complete read at most `carryMs` before. */
export type CoverageSegment = { readonly from: Instant; readonly to: Instant };

export type FeedTimeline = {
  readonly feedId: string;
  readonly version: number;
  /** The policy the timeline was built with; a new policy means a rebuild, never a mix. */
  readonly policy: string;
  readonly lastSeq: number;
  /** Jumps in `seq`: facts this timeline never saw, so its status time may be wrong after them. */
  readonly gaps: number;
  readonly clock: Instant | null;
  /** Start of the open coverage segment, or null while the feed is unobserved. */
  readonly coveredSince: Instant | null;
  /** When the open coverage segment ends unless another complete read arrives. */
  readonly coverageUntil: Instant | null;
  readonly evses: Readonly<Record<string, OpenSegment>>;
};

export const emptyFeedTimeline = (feedId: string, policy: StatusTimePolicy): FeedTimeline => ({
  feedId,
  version: 0,
  policy: policy.version,
  lastSeq: 0,
  gaps: 0,
  clock: null,
  coveredSince: null,
  coverageUntil: null,
  evses: {},
});

export type TimelineChange = {
  readonly state: FeedTimeline;
  /** Facts applied; ones at or below `lastSeq` are redeliveries and skipped. */
  readonly applied: number;
  readonly segments: readonly StatusSegment[];
  readonly coverage: readonly CoverageSegment[];
};

/** Pure: folds facts, in `seq` order, into the timeline, returning the segments they closed. */
export const applyPublishedObservations = (
  initial: FeedTimeline,
  observations: readonly PublishedObservation[],
  policy: StatusTimePolicy,
): TimelineChange => {
  if (initial.policy !== policy.version)
    throw new Error(`FeedTimeline ${initial.feedId} was built with ${initial.policy}, not ${policy.version}`);
  const evses: Record<string, OpenSegment> = { ...initial.evses };
  const segments: StatusSegment[] = [];
  const coverage: CoverageSegment[] = [];
  let { lastSeq, gaps, clock, coveredSince, coverageUntil } = initial;
  let applied = 0;

  const close = (evseKey: string, open: OpenSegment, to: Instant): void => {
    if (open.since < to)
      segments.push({ evseKey, from: open.since, to, status: open.status, description: open.description });
  };
  /** Replace the open segment from `now`; one opened at `now` is replaced in place, never left empty. */
  const reopen = (evseKey: string, open: OpenSegment, next: Omit<OpenSegment, 'since'>, now: Instant) => {
    close(evseKey, open, now);
    evses[evseKey] = { ...next, since: now };
  };

  for (const o of observations) {
    if (o.seq <= lastSeq) continue;
    applied++;
    if (o.seq !== lastSeq + 1) gaps++;
    lastSeq = o.seq;
    const now = (clock === null ? o.at : Math.max(clock, o.at)) as Instant;
    clock = now;
    if (coveredSince !== null && coverageUntil !== null && now > coverageUntil) {
      coverage.push({ from: coveredSince, to: coverageUntil });
      coveredSince = null;
      coverageUntil = null;
    }
    switch (o.kind) {
      case 'StatusPublished': {
        const open = evses[o.evseKey];
        if (open === undefined) evses[o.evseKey] = { status: o.status, description: null, since: now };
        else if (!samePublishedStatus(open.status, o.status))
          reopen(o.evseKey, open, { status: o.status, description: open.description }, now);
        break;
      }
      case 'EvseDescribed': {
        // A description can't be placed in time without a status; the decider always sends the status first.
        const open = evses[o.evseKey];
        if (open !== undefined && !sameDescription(open.description, o.description))
          reopen(o.evseKey, open, { status: open.status, description: o.description }, now);
        break;
      }
      case 'EvseWithdrawn': {
        const open = evses[o.evseKey];
        if (open !== undefined) {
          close(o.evseKey, open, now);
          delete evses[o.evseKey];
        }
        break;
      }
      case 'FeedRead':
        if (o.complete) {
          coveredSince ??= now;
          coverageUntil = (now + policy.carryMs) as Instant;
        }
        break;
      case 'Noted':
        break;
    }
  }

  if (applied === 0) return { state: initial, applied, segments, coverage };
  return {
    state: { ...initial, lastSeq, gaps, clock, coveredSince, coverageUntil, evses },
    applied,
    segments,
    coverage,
  };
};

/**
 * The still-open parts of a timeline, closed at its clock: every EVSE's open segment, and the open
 * coverage segment up to its end or the clock, whichever is first. Read models add these to the
 * closed segments, so a report sees all the status time settled so far.
 */
export const openParts = (
  s: FeedTimeline,
): { readonly segments: readonly StatusSegment[]; readonly coverage: readonly CoverageSegment[] } => {
  const clock = s.clock;
  if (clock === null) return { segments: [], coverage: [] };
  const segments: StatusSegment[] = [];
  for (const [evseKey, open] of Object.entries(s.evses))
    if (open.since < clock)
      segments.push({
        evseKey,
        from: open.since,
        to: clock,
        status: open.status,
        description: open.description,
      });
  const coverage: CoverageSegment[] = [];
  if (s.coveredSince !== null && s.coverageUntil !== null) {
    const to = Math.min(clock, s.coverageUntil) as Instant;
    if (s.coveredSince < to) coverage.push({ from: s.coveredSince, to });
  }
  return { segments, coverage };
};
