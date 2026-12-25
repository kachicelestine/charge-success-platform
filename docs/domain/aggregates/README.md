# Aggregate design canvases

One canvas per implemented aggregate: purpose, the invariants it guarantees, the commands it
handles, the events it emits, and its measured size and throughput. Sizes come from the 40-charger,
14-day baseline played live through the stack (seed 42, simulated data; see
[capacity.md](../../capacity.md)).

| Aggregate | Context | Canvas |
|---|---|---|
| `FrameStream` | ocpp-ingestion | [frame-stream.md](frame-stream.md) |
| `StationActivity` | charging-sessions | [station-activity.md](station-activity.md) |
| `StationHealth` | charger-health | [station-health.md](station-health.md) |
| `FeedTimeline` | charger-health | [feed-timeline.md](feed-timeline.md) (real open data, not the simulated baseline) |
| `StationDiagnosis` | diagnostics | [station-diagnosis.md](station-diagnosis.md) (measured offline; live sizes come with the Postgres store) |
| `StationPower` | charger-health | [station-power.md](station-power.md) (measured offline on the simulated scenarios) |
| `StationPayments` | payment-assurance | [station-payments.md](station-payments.md) (sizes come with the simulated payment provider) |

Planned aggregates (`OutageRecord`, `WorkOrder`, `ChargerCredential`) get a canvas in the PR that
introduces them. `FailureCase` became an entity inside `StationDiagnosis` (ADR 0020).
