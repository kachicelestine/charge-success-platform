# 0008 · Attempts and sessions live in a per-station aggregate

- Status: Accepted · 2026-12-22

## Context

The initial domain sketch had `Attempt` and `Session` as separate aggregates. Building them showed
invariants that cross connectors and attempts at the same station:

- A card tap or app start often arrives **before** the connector is known; it must bind to the
  next plug-in on any connector within 3 minutes, exactly once.
- Whether an attempt is a retry depends on failures decided on **other connectors** of the station
  in the last 10 minutes.
- A station reboot or station-level fault ends every open attempt at once.

Splitting these across aggregates would need cross-aggregate transactions or sagas for decisions
that must be atomic.

## Decision

`StationActivity` (charging-sessions) is the aggregate root, one per charger (station). `Attempt`
and `Session` are entities inside it, still referenced elsewhere by ID only. Likewise
`StationHealth` (charger-health) contains `PortHealth` entities, because a station-level (EVSE 0)
fault takes every port down.

## Consequences

- The station is the Kafka key and has a single writer, so the aggregate never contends.
- Size is bounded by policy (history 16 decisions, at most 64 evidence references per attempt).
- One transaction changes one aggregate, as the aggregate rules require. Supersedes the initial split.
