# charger-health

Bounded context · **core domain** · owner: charger-health team (CODEOWNERS)

## Purpose

Measures what chargers *report*: per-port uptime with the NEVI formula (23 CFR 680.116), split by
UTC day, and the current reported state of every port. Showing reported uptime beside FTCSR is the
product's headline.

It also keeps **status time** for real open data: how long each EVSE of a UK or EU feed spent in
each published status, and how long the collector didn't see the feed
([spec](../../docs/specs/status-time.md)). The compliance rule packs read it. Status-truth and
power-quality signals arrive later in M2.

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Uptime | Port availability by the NEVI formula, and only that (`docs/specs/nevi-uptime.md`) |
| Port state | `Up`, `Down` (faulted or unavailable), `Offline` (charger disconnected) or `Unknown` (before the first report; outside the measured period) |
| Reported status | What the charger said (`Available`, `Faulted`…). Never called bare "status" in code |
| Station health | The `StationHealth` aggregate: all ports of one station; a station-level (EVSE 0) fault takes every port down |
| Published status | What an open-data feed gives an EVSE: one of OCPI's nine words, or an *unrecognised* value kept raw. Which ones count as working is a rule pack's decision |
| Status time | Per EVSE, time in each published status, or *unobserved* |
| Coverage | Time the collector saw the feed: from a complete poll until the next one, for at most 30 minutes |
| Feed timeline | The `FeedTimeline` aggregate: one feed's open segments and coverage |

## Events

- **Consumes** `charger-events.v1` (connector status, connect/disconnect, boot, heartbeats and other
  time-advancing events). Deduplicates on the per-charger `seq`.
- **Consumes** `status-observations.v1` (open-data facts, key = feedId). Deduplicates on the per-feed
  `seq`, counts any jump as a gap, and ignores fact types it doesn't know without losing its place.
- **Publishes** nothing yet. `signals.v1` and `uptime.v1` arrive with status-truth in M2.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `HealthUnitOfWork` / `HealthTransaction` | outbound | `InMemoryHealthStore`, `PostgresHealthStore` (schema `health`) |
| `HealthReadModel` | outbound (query) | the same two stores |
| `applyHealthEvents` | command | `createHealthBatchHandler` |
| `healthQueries` | query | the API |
| `StatusTimeUnitOfWork` / `StatusTimeTransaction` | outbound | `InMemoryStatusTimeStore`, `PostgresStatusTimeStore` (schema `health`) |
| `StatusTimeReadModel` | outbound (query) | the same two stores |
| `applyStatusObservations` | command | `createStatusObservationsBatchHandler` |
| `statusTimeQueries` | query | `compliance`'s rule packs (as its `StatusTimeSource`) |

## Invariants (StationHealth)

1. Up + down + offline time accrued per port equals the observed time, and is split at UTC midnight.
2. Time accrues once: events at or below the high-water `seq` change nothing, so the additive
   `port_daily` read model never double-counts.

## Invariants (FeedTimeline)

1. Each fact applies once; a jump in `seq` is counted, never bridged silently.
2. An EVSE's segments never overlap and are never empty; coverage segments never overlap.
3. Observed + unobserved time = published time, for every EVSE and window.

## Storage (schema `health`)

`station_health` (aggregate JSON + `version`), `port_daily` (additive per-port, per-day time),
`port_state` (current state). `feed_timeline` (aggregate JSON + `version`), `status_segment` and
`coverage_segment` (closed segments, appended once each).

## Tests

Domain specs (the uptime paradox, midnight splits, station-level faults, NEVI formula) · the store
contract against in-memory and Postgres, compared with an in-memory oracle.

Status time: worked examples of each rule; a property that every published millisecond lands in
exactly one interval; generated poll histories run through open-data-ingestion's real decider and
contract and compared with a minute-by-minute model; batching and redelivery change nothing; the
status-time store contract against in-memory and Postgres.
