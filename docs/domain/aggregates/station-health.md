# StationHealth (charger-health, core domain)

**Purpose.** Track what a charger *reports* about its ports, and accrue NEVI port uptime (23 CFR
680.116) per port and UTC day.

**Identity and lifecycle.** One per station (`chargerId`), with `PortHealth` entities inside,
because an EVSE 0 (station-level) status covers every port (ADR 0008). Code:
`modules/charger-health/src/domain/station-health.ts`, `uptime.ts`.

## Invariants

1. Up + down + offline time accrued per port equals the observed time, split at UTC midnight.
2. Time accrues once. Events at or below the high-water `seq` change nothing, so the additive
   `port_daily` read model never double-counts.
3. Each port has exactly one state at a time: `Up`, `Down`, `Offline` or `Unknown`.

## Commands → events

| Command | Effect |
|---|---|
| `ApplyHealthEvent` (connector status, connect/disconnect, boot, heartbeats and other time-advancing charger events) | Port state transitions, plus time accrued into `health.port_daily` and `health.port_state` in the same transaction |

No integration events yet. `signals.v1` (status discrepancies, power-quality clusters) and
`uptime.v1` arrive in M2.

## Measured (baseline, live)

| | |
|---|---|
| State size | **351 bytes** per station |
| Saves | 36 versions per station over the run |
