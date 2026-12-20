# charger-health

Bounded context · **core domain** · owner: charger-health team (CODEOWNERS)

## Purpose

Measures what chargers *report*: per-port uptime with the NEVI formula (23 CFR 680.116), split by
UTC day, and the current reported state of every port. Showing reported uptime beside FTCSR is the
product's headline. Status-truth and power-quality signals arrive in M2.

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Uptime | Port availability by the NEVI formula, and only that (`docs/specs/nevi-uptime.md`) |
| Port state | `Up`, `Down` (faulted or unavailable), `Offline` (charger disconnected) or `Unknown` (before the first report; outside the measured period) |
| Reported status | What the charger said (`Available`, `Faulted`…). Never called bare "status" in code |
| Station health | The `StationHealth` aggregate: all ports of one station; a station-level (EVSE 0) fault takes every port down |

## Events

- **Consumes** `charger-events.v1` (connector status, connect/disconnect, boot, heartbeats and other
  time-advancing events). Deduplicates on the per-charger `seq`.
- **Publishes** nothing yet. `signals.v1` and `uptime.v1` arrive with status-truth in M2.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `HealthUnitOfWork` / `HealthTransaction` | outbound | `InMemoryHealthStore`, `PostgresHealthStore` (schema `health`) |
| `HealthReadModel` | outbound (query) | the same two stores |
| `applyHealthEvents` | command | `createHealthBatchHandler` |
| `healthQueries` | query | the API |

## Invariants (StationHealth)

1. Up + down + offline time accrued per port equals the observed time, and is split at UTC midnight.
2. Time accrues once: events at or below the high-water `seq` change nothing, so the additive
   `port_daily` read model never double-counts.

## Storage (schema `health`)

`station_health` (aggregate JSON + `version`), `port_daily` (additive per-port, per-day time),
`port_state` (current state).

## Tests

Domain specs (the uptime paradox, midnight splits, station-level faults, NEVI formula) · the store
contract against in-memory and Postgres, compared with an in-memory oracle.
