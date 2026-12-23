# FeedTimeline (charger-health, core domain)

**Purpose.** Turn one open-data feed's facts into status time: how long each EVSE spent in each
published status, and how long the collector didn't see the feed (unobserved). The rules are the
[status-time spec](../../specs/status-time.md).

**Identity and lifecycle.** One per feed (`feedId`), holding one open segment per published EVSE
and the feed's open coverage. The feed is the consistency boundary because its facts carry one
gap-free `seq` and one coverage: a complete poll vouches for every EVSE at once. Code:
`modules/charger-health/src/domain/feed-timeline.ts`.

## Invariants

1. Each fact applies at most once (`lastSeq`). A jump in `seq` is counted in `gaps` and shown with
   every result.
2. Time never runs backwards: a fact stamped before the clock applies at the clock.
3. An EVSE's segments never overlap and are never empty. A change of status or description closes
   the open segment at the poll that saw it.
4. Coverage segments never overlap. Each starts at a complete poll and ends at most 30 minutes
   (`carryMs`) after the last complete poll.
5. Nothing is decided beyond `clock`, the newest fact's time.
6. A timeline built with one policy version refuses facts under another.

## Commands → events

| Command | Effect |
|---|---|
| `ApplyStatusObservations` (a feed's `status-observations.v1` facts, in `seq` order) | Closed segments appended to `health.status_segment` and `health.coverage_segment` in the same transaction that saves the aggregate |

No integration events yet. The `compliance` rule packs read status time through the query
`statusTime(feedId, window)`.

## Measured (the collector's log of 2026-12-23, replayed; real data, not published)

| | |
|---|---|
| State size | **150–215 bytes per EVSE**: 1.2 MB for the largest feed (6,283 EVSEs) |
| Closed segments | about 11,000 in the largest feed's first 4.4 hours, most of them `Available` ↔ `Charging` |
| Coverage segments | 2–4 per feed per day so far: one per break longer than 30 minutes |
| Replay | about 55,000 facts from five feeds in under two seconds |

**Known cost.** The whole state is saved with each batch (up to 500 facts), so the largest feed
rewrites about 1.2 MB of JSON per poll: about 350 MB a day before Postgres compresses it. The
laptop handles it. If it ever matters, open segments move to a row-per-EVSE table updated only
when an EVSE changes. The aggregate and its invariants stay the same.
