# 0014 · Open-data collection: real UK feeds, archive first

- Status: Accepted · 2026-12-22 · decision 4 amended by [ADR 0018](0018-unreached-polls-do-not-back-off.md)
- Context: [design doc 0002](../design/0002-m2-why-charging-fails.md) §3 (did it really fail?) and its gate, §3.4

## Context

M2's first question needs real status data, not only simulation. Design doc 0002 set a one-day
gate: are UK operator feeds reachable, licensed for this use, and usable? This records the answer
and how the data is collected.

**What the law says** (read on legislation.gov.uk and GOV.UK on 2026-12-22):

- Regulation 10(4): a change in an EVSE's status must be reflected in the open data within 30
  seconds. 10(5): the data must be free, machine-readable, and published "without any requirement
  to agree to terms and conditions". 10(6)(a): "working" means available, charging or reserved.
- The regulation text names no data standard or licence. The GOV.UK guidance does: OCPI 2.2.1
  Locations (§8.3.1–8.3.3) and tariffs (§11.3.1), open in line with the Open Government Licence,
  applying from 24 November 2024.
- Regulation 7(3): a charge point is **reliable** while working *or ineligible for measurement
  (unknown or blocked)*; 7(4): not reliable while inoperative or out of order; 7(5): only access
  hours are assessed. The guidance's formula instead removes BLOCKED, PLANNED, REMOVED and UNKNOWN
  time from the denominator. The two give different numbers; slice 2 computes both, each labelled
  with its source.
- The National Chargepoint Registry closed on 28 November 2024, so there is no national aggregate:
  each operator publishes its own feed and lists the URL on its own website.

**Gate result.** One GET per feed on 2026-12-22 (a generic User-Agent, no key):

| Feed | Shape | EVSEs | Rapid (≥ 50 kW) | Notes |
|---|---|---|---|---|
| `uk-1` | OCPI envelope, 1 page, about 2 MB | 3,095 | 3,095 | `Cache-Control: max-age=60`, no ETag; median EVSE timestamp age 79 min |
| `uk-2` | OCPI envelope, 1 page, about 1 MB | 1,042 | 440 | 20% OutOfOrder; median timestamp age about 16 h; 16 s to answer |
| `uk-3` | OCPI envelope, paginated (`Link: rel="next"`, about 127 pages of 50), weak ETag | about 6,300 locations | 0 | Statuses `WORKING` and `FAULTED` are not OCPI values; answered 403 after 70 pages read 250 ms apart, then after 6 pages read 3 s apart |
| `uk-4` | `data` without `status_code` (not the OCPI envelope), 1 page, 2.2 MB | 1,733 | 58 | A rate-limit header of 6; the published URL's path says "development" |

Feeds that need an API key, a request form, Basic authentication or their own terms were left
out; one probed endpoint answered 401. Getting a key means a person accepting terms, so it isn't
done here.

**Outcome: the gate passed.** Four feeds are usable without a key; three carry rapid chargers,
which regulation 7 measures. One of the four, `uk-3`, then turned the collector away twice
(below), so three are polled.

## Decision

1. **A new anti-corruption layer, `open-data-ingestion`, and a new deployable,
   `apps/open-data-collector`.** No OCPI type leaves the module.
2. **Archive first.** Each poll reads every page, stores every raw body it reads (gzip,
   content-addressed by SHA-256, error pages included), decides the facts with the pure
   `FeedSnapshot` decider, appends one NDJSON line for the poll, and only then moves state. A body
   over the page or poll cap is abandoned unread, to protect memory, so it is not archived: the
   poll records the `TooLarge` failure instead. Nothing is acknowledged until the file and every
   new directory entry leading to it are fsynced. An append that fails part-way is cut back before
   the error is reported; if even that fails, the collector exits and start-up repairs the file.
   State is rebuilt by replaying the log at start-up: a half-written last line is cut off, and a
   gap or repeat in the fact numbers stops the collector. A record is never written to a day file
   older than the newest one, so a clock set back across midnight can't reorder the log. Every
   number this project publishes from real data can be recomputed from the raw bodies.
3. **Facts, not snapshots.** The log holds changes: `EvseStatusObserved` (only when the status
   changes), `EvseDescribed`, `EvseVanished` (only after a complete poll), `DataQualityIssueFound`,
   and `FeedPolled` with the outcome and freshness. A non-OCPI status is kept raw as
   *unrecognised*; mapping it is a later, versioned decision, never a guess in the adapter.
4. **Courtesy.** Intervals of 5, 10, 60 and 15 minutes, never below a feed's own cache lifetime.
   Pages are read one at a time, 250 ms apart, with ETag revalidation. The collector follows
   `next` links on the feed's own origin only, follows no redirects, and caps each poll (400 pages,
   16 MiB a page, 96 MiB a poll, 120 s a page). A next link that isn't a URL ends the poll as
   partial, never as complete. The collector honours Retry-After wherever it arrives (first page or
   mid-feed, and however long), backs off exponentially (up to 6 h) after any poll that didn't
   complete, and spreads polls with jitter. The backoff and any Retry-After are in the log, so a
   restart keeps them. The User-Agent names the software only.

   **Pausing is a person's decision, recorded in the catalogue.** The collector itself retries a
   refusal (401, 403) with the same backoff, up to every 6 hours, and the failure shows in its
   metrics. `uk-3` answered 403 after 70 pages read 250 ms apart, and again after 6 pages read 3 s
   apart, so it was paused by hand: it stays in the catalogue with the reason and is never polled.
   It has no rapid chargers, so the regulation 7 measurement doesn't need it. Any other feed that
   refuses access is reviewed the same way.
5. **Anonymity.** The catalogue (`apps/open-data-collector/feeds/uk.json`) uses neutral IDs and
   cites each operator's own open-data page as the source of its URL, because the collector needs
   the URL. Metrics labelled with those IDs stay on the local ops port. Published reports are
   aggregate: they never name or rank an operator, and any per-feed view uses labels derived from a
   key that isn't committed, so a reader can't map them back through the catalogue.
6. **Hosting: the development laptop for now.** Compose profile `open-data`,
   `restart: unless-stopped`, data in a named volume. When the laptop sleeps or is offline, polls
   stop; the gaps show in the `FeedPolled` times and are reported, never filled in. A small cloud
   instance would remove most gaps, but it has a running cost, so it is the owner's decision and is
   left open.
7. **Scope of this step.** The integration event `status-observations.v1` (Kafka, for
   `charger-health`) and the EU DATEX II access point follow in the next pull request. The first
   replays this log, so collection does not wait for either.

## Consequences

- Disk: the first poll of all four feeds (one stopped early) wrote about 1 MB of gzip bodies and
  5 MB of log, because first sight records every EVSE. Later polls record only changes, so the estimate is about 100 MB a day,
  under 1 GB a week, to be checked in the 7-day run.
- A poller every 5 to 60 minutes cannot verify the 30-second rule. The data-quality report shows
  freshness from the feeds' own timestamps instead, and says so.
- Exceptional openings and closings aren't modelled, so access hours are approximate where a feed
  publishes exceptions.
- One process writes each feed's log; running two collectors on one volume is not supported.
- Real data shows only what chargers say about themselves (design doc 0002 §3.3). Attempt-level
  truth still comes from simulation and the real charger stack.

## Alternatives considered

- **Store a parsed snapshot each poll.** It duplicates the raw bodies, and every report would
  have to diff snapshots again to find the changes. Facts are computed once, at poll time, by a
  tested decider.
- **Publish to Kafka from the start.** It would tie collection to the core stack being up. The log
  is replayable, so publishing can follow without losing a poll.
- **Run the poller on a CI scheduler.** Scheduled CI jobs start late and aren't meant for
  continuous collection; the gaps would be worse than a laptop's.

## Sources (read 2026-12-22)

- The Public Charge Point Regulations 2023, [regulation 10](https://www.legislation.gov.uk/uksi/2023/1168/regulation/10/made) and [regulation 7](https://www.legislation.gov.uk/uksi/2023/1168/regulation/7/made)
- [Public Charge Point Regulations 2023: guidance](https://www.gov.uk/government/publications/the-public-charge-point-regulations-2023-guidance/public-charge-point-regulations-2023-guidance) (GOV.UK)
- [EV charge points in the United Kingdom](https://wiki.openstreetmap.org/wiki/EV_charge_points_in_the_United_Kingdom) (OpenStreetMap wiki: the registry's closure, operator feed list)
- The operators' own open-data pages, cited per feed in `apps/open-data-collector/feeds/uk.json`
