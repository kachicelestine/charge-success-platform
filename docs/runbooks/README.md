# Runbooks

One per alert in [`infra/observability/alerts.yaml`](../../infra/observability/alerts.yaml). Each one
says what the alert means, what is at risk, how to diagnose it, how to mitigate it and what to
follow up. Commands assume the local Compose stack (project `csp`, run from `infra/compose`); in a
hosted environment, use the equivalent service and metrics endpoints.

| Alert | Severity | Runbook |
|---|---|---|
| GatewayDown | page | [gateway-down.md](gateway-down.md) |
| GatewayAddedLatencyHigh | page | [gateway-latency.md](gateway-latency.md) |
| MirrorBacklogGrowing · MirrorRefusingRecords · MirrorUnreportedGap | ticket · page · page | [mirror-backlog.md](mirror-backlog.md) |
| PipelineFreshnessSlow · PipelineBatchesFailing | ticket · page | [pipeline-lag.md](pipeline-lag.md) |
| ContractViolations | ticket | [contract-violations.md](contract-violations.md) |
| DataQualitySpike | ticket | [data-quality.md](data-quality.md) |

The first rule of every runbook: **charging traffic comes first.** Never take an action that
disconnects chargers to protect analytics data.
