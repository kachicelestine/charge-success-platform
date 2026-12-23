# Metric spec: status time from open data

- Status: **v1 (`status-time@v1`), in force** · 2026-12-23
- Code: [`feed-timeline.ts`](../../modules/charger-health/src/domain/feed-timeline.ts) (the
  `FeedTimeline` aggregate), [`status-time.ts`](../../modules/charger-health/src/domain/status-time.ts)
  (splitting time by coverage)
- Owner: `charger-health`
- Input: `status-observations.v1`, the facts the open-data collector decides at each poll
  ([ADR 0014](../adr/0014-open-data-collection.md), [ADR 0016](../adr/0016-poll-log-as-outbox.md))
- Read by: the region rule packs in `compliance` (UK regulation 7, EU AFIR data duties; next in M2)

Status time is how long each EVSE spent in each status its operator published, and how long we
didn't see it at all. Rule packs read it and decide what counts as working; this spec decides only
what the published data says, and when.

## 1. What is measured

For every EVSE of every feed, a sequence of **status intervals**. Each one covers a period in which
the EVSE was published, and is either:

- **observed**, with the published status (one of OCPI's nine words, or an *unrecognised* value kept
  raw) and the description in force (rated power, access hours); or
- **unobserved**: the EVSE was published, but the collector didn't see the feed then.

Every millisecond an EVSE was published lands in exactly one interval, so for any window,
observed time + unobserved time = published time. A property test checks this.

## 2. Rules (v1)

1. **Facts in order, each once.** Facts are applied in the feed's `seq` order. One already applied
   changes nothing, so redelivery is harmless. A jump in `seq` means facts were lost upstream: it is
   counted (`gaps`), shown with every result, and counted in the pipeline's
   `status_observation_gaps_total` metric. It is never silently bridged. The topic keeps every fact
   (ADR 0019), so a consumer that starts late still begins at seq 1.
2. **Published from first sight until withdrawn.** An EVSE is published from the poll that first
   shows it until a complete poll leaves it out (`EvseVanished`). It can come back later; its time
   restarts then.
3. **A change counts from the poll that saw it.** Not from the feed's own timestamp, because the
   timestamps can't be trusted: the EU access point gives none per charging point, and one UK feed
   changed status 157 times in under a day without changing the timestamp (both recorded as
   data-quality issues). Poll time is the one clock this system controls.
   - *Error bound:* a change is placed at the first successful poll after it, so it is late by up
     to the time since the last successful poll. While polling runs normally, that is one polling
     interval: 5 to 15 minutes, by feed. Failed polls make it longer. Say the last good poll is at
     10:11, the status changes at 10:12, and polling recovers only at 11:11: the change is placed at
     11:11, 59 minutes late. Coverage (rule 4) limits the effect on the totals. After 30 minutes the
     time counts as unobserved, not as the old status, so at most 30 minutes per change goes to the
     wrong status. Changes into and out of a status are delayed alike, so over many changes the
     totals are not pushed one way.
4. **Coverage.** A complete poll vouches for every EVSE the feed publishes until the next complete
   poll, for at most **30 minutes** (`carryMs`). Partial and failed polls vouch for nothing. A
   change a partial poll reveals still applies.
   - Time outside coverage is **unobserved**, whatever the cause: the laptop asleep, our internet
     down, or the feed down. Status time doesn't try to say whose fault a gap is; the data-quality
     report does.
   - *Why 30 minutes:* twice the longest polling interval in the catalogues (15 minutes). One late
     or failed poll doesn't break coverage for any feed; anything longer shows as unobserved.
5. **Settled up to the newest fact.** Status time is final up to the time of the newest fact
   applied (`settledUntil`), and nothing after it is counted. Time never runs backwards: a fact
   stamped before the clock (a host clock set back) applies at the clock.
6. **The description travels with the time.** A new description (rated power, access hours) splits
   the interval, so a rule pack always sees the description that was in force.

What this spec does **not** decide: which statuses count as working or reliable (each rule pack's
mapping), access hours (UK regulation 7(5), applied by its pack), or whether a status was true
(status says what a charger reports about itself; design doc 0002 §3.3).

## 3. Worked example

One EVSE (rated 150 kW). Polls, all complete: at 10:01 it is `AVAILABLE`, at 10:11 `OUTOFORDER`, at
11:11 still `OUTOFORDER`. Window 10:06 to 10:51.

| Period | Why | Interval |
|---|---|---|
| 10:06–10:11 | Available from 10:01; window starts 10:06 | observed `Available`, 5 min |
| 10:11–10:41 | the 10:11 poll vouches for 30 minutes | observed `OutOfOrder`, 30 min |
| 10:41–10:51 | no complete poll until 11:11 | unobserved, 10 min |

Totals: `Available` 5 min, `OutOfOrder` 30 min, unobserved 10 min, so 45 minutes published in the
window. The test "clips to a window" in `modules/charger-health/test/application/status-time.test.ts`
checks this case.

## 4. How it is computed and stored

- The `FeedTimeline` aggregate (one per feed; [canvas](../domain/aggregates/feed-timeline.md)) keeps
  each EVSE's open segment and the feed's open coverage. Each fact that closes a segment appends it
  to `health.status_segment` or `health.coverage_segment`, in the same transaction that saves the
  aggregate. Segments are written only on change, so storage grows with the facts, not with time.
- A query joins closed and open segments, clips them to the window and splits them by coverage
  (`statusIntervals`). The same pure code runs over Kafka (the pipeline's consumer group
  `csp-charger-health-status-time`) and over a replay of the collector's log, and a property test
  shows the batching or redelivery of facts doesn't change the result.
- **Checked against a model:** generated poll histories go through open-data-ingestion's own
  decider and the `status-observations.v1` contract, and the status time that comes out must equal
  a minute-by-minute model of the polls that shares no code with the aggregate.
- **Checked on real data** (the collector's log of 2026-12-23, replayed in a scratch run, not
  published): about 55,000 facts from five feed logs; no invalid records, no gaps, under two seconds.
  From 11:26 to 13:56 UTC every feed's DNS lookups failed at once (the host's internet was down).
  That time is unobserved, not counted as any status.

## 5. Changing the rules

A new rule means a new version (`status-time@v2`) and a rebuild: a timeline built with one version
refuses facts under another, so two versions never mix. To rebuild, read `status-observations.v1`
from the beginning under a new consumer group. The topic keeps every fact (ADR 0019), and the
collector's poll log, from which the topic itself can be refilled, stays the record (ADR 0016).
