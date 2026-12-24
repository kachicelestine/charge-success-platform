# charger-health

Bounded context · **core domain** · owner: charger-health team (CODEOWNERS)

## Purpose

Measures what chargers *report*: per-port uptime with the NEVI formula (23 CFR 680.116), split by
UTC day, and the current reported state of every port. Showing reported uptime beside FTCSR is the
product's headline. It also records every **outage segment**, so compliance can decide which outages
NEVI lets an operator exclude (ADR 0023). Charger-health never assigns a regulatory category itself.

It also keeps **status time** for real open data: how long each EVSE of a UK or EU feed spent in
each published status, and how long the collector didn't see the feed
([spec](../../docs/specs/status-time.md)). The compliance rule packs read it.

And it keeps **power signals**: for every transaction that ends, how much power the site could
offer, against the most it has offered, and whether back-to-back sessions drained it
([spec](../../docs/specs/power-signals.md), ADR 0021). Status truth arrives later in M2.

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Uptime | Port availability by the NEVI formula, and only that (`docs/specs/nevi-uptime.md`) |
| Port state | `Up`, `Down` (faulted or unavailable), `Offline` (charger disconnected) or `Unknown` (before the first report; outside the measured period) |
| Reported status | What the charger said (`Available`, `Faulted`…). Never called bare "status" in code |
| Station health | The `StationHealth` aggregate: all ports of one station; a station-level (EVSE 0) fault takes every port down |
| Outage segment | A maximal interval of one port in one outage state (`Down` or `Offline`): the seq and instant that opened and closed it, the state it came from and went to next, and whether the whole station caused it (disconnected, or EVSE 0 down) |
| Published status | What an open-data feed gives an EVSE: one of OCPI's nine words, or an *unrecognised* value kept raw. Which ones count as working is a rule pack's decision |
| Status time | Per EVSE, time in each published status, or *unobserved* |
| Coverage | Time the collector saw the feed: from a complete poll until the next one, for at most 30 minutes |
| Feed timeline | The `FeedTimeline` aggregate: one feed's open segments and coverage |
| Power offered | The most a charger offered the car at a moment (OCPP `Power.Offered`). Never the power drawn, which the car decides |
| Reference power | The most a station has offered in any reading; it only grows |
| Chain | Back-to-back sessions at one station, each starting within 15 minutes of the last one's end |
| Supply verdict | `Full`, `Limited`, `Depleting`, `Exhausted` or `Unknown`, for one session, by `power/v1` |
| Station power | The `StationPower` aggregate: one station's reference, open transactions and chain |
| Offered-power ratio | Power offered ÷ reference power, weighted by session time |

## Events

- **Consumes** `charger-events.v1` (connector status, connect/disconnect, boot, heartbeats and other
  time-advancing events). Deduplicates on the per-charger `seq`.
- **Consumes** `status-observations.v1` (open-data facts, key = feedId). Deduplicates on the per-feed
  `seq`, counts any jump as a gap, and ignores fact types it doesn't know without losing its place.
- **Consumes** `charger-events.v1` a second time, as its own consumer group
  (`csp-charger-health-power`): transaction starts and ends and meter samples with power offered.
- **Publishes** `signals.v1` (key = chargerId): one `SessionPowerSummarised` per transaction end,
  through the outbox (`health.outbox`). `uptime.v1` arrives with status truth in M2.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `HealthUnitOfWork` / `HealthTransaction` | outbound | `InMemoryHealthStore`, `PostgresHealthStore` (schema `health`) |
| `HealthReadModel` | outbound (query) | the same two stores |
| `applyHealthEvents` | command | `createHealthBatchHandler` |
| `healthQueries` | query | the API; `portTimeAndOutages` (per-port time and the segments, from one read-only snapshot) is `compliance`'s NEVI `PortTimeSource` |
| `StatusTimeUnitOfWork` / `StatusTimeTransaction` | outbound | `InMemoryStatusTimeStore`, `PostgresStatusTimeStore` (schema `health`) |
| `StatusTimeReadModel` | outbound (query) | the same two stores |
| `applyStatusObservations` | command | `createStatusObservationsBatchHandler` |
| `statusTimeQueries` | query | `compliance`'s rule packs (as its `StatusTimeSource`) |
| `PowerUnitOfWork` / `PowerTransaction` | outbound | `InMemoryPowerStore`, `PostgresPowerStore` (schema `health`, with the outbox) |
| `PowerReadModel` | outbound (query) | the same two stores |
| `applyPowerEvents` | command | `createPowerBatchHandler` |
| `powerQueries` | query | the scenarios' verifier; the API later |

## Invariants (StationHealth)

1. Up + down + offline time accrued per port equals the observed time, and is split at UTC midnight.
2. Time accrues once: events at or below the high-water `seq` change nothing, so the additive
   `port_daily` read model never double-counts.
3. A port's closed and open outage segments add up to its accrued down + offline time, and a port has
   at most one open segment (property test; a unique partial index in Postgres). When another writer
   moved the aggregate without keeping segments (an older release), the charger's open segments are
   dropped before new ones are written, never closed across time nobody saw (contract test).

## Invariants (FeedTimeline)

1. Each fact applies once; a jump in `seq` is counted, never bridged silently.
2. An EVSE's segments never overlap and are never empty; coverage segments never overlap.
3. Observed + unobserved time = published time, for every EVSE and window.

## Invariants (StationPower)

1. Each charger event applies once (`lastSeq`).
2. Every transaction end gets exactly one session summary, `Unknown` included, with evidence that
   is never empty and never later than the end.
3. The reference only grows.
4. A verdict reads only the station's own past and never changes once published.
5. The chain keeps at most 10 links, and a transaction silent for 2 days is dropped.

## Storage (schema `health`)

`station_health` (aggregate JSON + `version`), `port_daily` (additive per-port, per-day time),
`port_state` (current state), `outage_segments` (one row per segment, written with the aggregate and
only ever updated to close it) and `outage_segment_marks` (per charger, the aggregate seq its
segments reach; migration 0006). `feed_timeline` (aggregate JSON + `version`), `status_segment` and
`coverage_segment` (closed segments, appended once each). `station_power` (aggregate JSON +
`version`), `session_power` (one row per summary, inserted once), `outbox` (`signals.v1`).

## Tests

Domain specs (the uptime paradox, midnight splits, station-level faults, NEVI formula, outage
segments and their station-wide flag) · the store contract against in-memory and Postgres, compared
with an in-memory oracle, including per-port time and the segments of a power cut and an
under-voltage day.

Status time: worked examples of each rule; a property that every published millisecond lands in
exactly one interval; generated poll histories run through open-data-ingestion's real decider and
contract and compared with a minute-by-minute model; batching and redelivery change nothing; the
status-time store contract against in-memory and Postgres.

Power signals: specifications for each verdict, chain breaks, sessions with missed starts, and
evidence; properties that every end gets one summary, the reference is the running maximum,
redelivery and batching change nothing, and the chain stays bounded; the power store contract
(a draining queue through real ingestion on OCPP 1.6 and 2.0.1, compared with an oracle; outbox rows
valid against `signals.v1`; rollback; concurrent saves) against in-memory and Postgres.
