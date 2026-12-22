# Service level objectives

What the platform promises, how each promise is measured, and where it stands on the development
laptop today. Alerts implementing these are in
[`infra/observability/alerts.yaml`](../infra/observability/alerts.yaml), with
[runbooks](runbooks/README.md).

The SLOs below are **proposed starting values**. The laptop figures come from one
run and are evidence of behaviour, not of production capacity. The 10k-charger run on production-like
hardware is M5.

## Objectives

| # | Objective | Target | SLI (PromQL or check) | Laptop, 2026-12-22 |
|---|---|---|---|---|
| 1 | **Gateway passthrough availability** | 99.95% a month | Bridged ÷ attempted upgrades: `sum(rate(csp_gateway_connections_total{outcome="bridged"}[30d])) / sum(rate(csp_gateway_connections_total[30d]))`, plus `up{job="csp-gateway"}` | 40 of 40 connections bridged. Not measurable over a month locally. |
| 2 | **Added latency** per frame | p99 ≤ 20 ms | Handler p99 + event-loop delay p99: `histogram_quantile(0.99, rate(csp_gateway_frame_handler_ms_bucket[5m])) + csp_gateway_event_loop_delay_ms{quantile="0.99"}` | **Met at low load**: loop p99 ≈ 2 ms idle. **Missed at 540 records/s on a 1-CPU cap**: handler p99 in the 10–20 ms bucket; loop delay p99 43 ms (median of 5-s intervals), worst 71 ms. See [capacity.md](capacity.md). |
| 3 | **Pipeline freshness** | p95 ≤ 5 s per hop | `histogram_quantile(0.95, sum by (le, group) (rate(csp_pipeline_consumer_lag_ms_bucket[5m])))` | Downstream hops (charging, health): p90 ≤ 250 ms. **Ingestion missed during the burst**: p50 ≤ 5 s, p90 ≤ 10 s. It caught up within 73 s after the burst. |
| 4 | **Zero lost acknowledged frames** | 0 | `csp_gateway_mirror_unreported_gap_total` = 0, and refused records only ever as reported `MirrorGap`s; live completeness check (`verify`) | **Met**: 116,484 records acknowledged, shipped and stored; 0 refused; every connection gap-free |
| 5 | **Zero double-counted attempts** | 0 | Live equivalence (`verify`); property tests; a reconciliation job comparing attempts with driver intents (planned, M5) | **Met**: 4,054 = 4,054 attempt by attempt (live vs replay of the stored evidence); offline 3,656 intents = 3,656 attempts |

### Why these SLIs

- **Added latency is measured inside the gateway, not at a client.** Through Docker Desktop's
  Windows port forwarder, round trips straight to the stub CSMS already show a p95 near 100 ms.
  That is the forwarder's noise, not the gateway's. The relay runs before the mirror in the same
  handler, so a frame's added latency is bounded by the time spent in that handler plus the time it
  waited for the event loop. Both are exported.
- **Freshness is per hop**, using `now − record timestamp` at processing time. End-to-end freshness
  from charger to dashboard is roughly the sum of the ingestion hop and the slower downstream hop.
- **Correctness SLOs (4 and 5) are zero-tolerance.** They are checked by construction (WAL, MirrorGap,
  high-water marks, outbox) and by verification, not sampled.

## Error budgets

| Objective | Budget a month | Spent by |
|---|---|---|
| Availability 99.95% | 21.9 minutes of failed upgrades, or of an instance down while chargers are connected | Crashes; deploys that disconnect chargers en masse (deploys must drain, spreading reconnects) |
| Latency | 1% of frames above 20 ms | CPU saturation, GC pauses, CPU-quota throttling |
| Freshness | 5% of records older than 5 s per hop | Pipeline saturation, Postgres slowness, rebalances |

**Policy.**
- While a budget is healthy, ship normally.
- Below 25% remaining in the month: changes to the affected path need a load-test result in the PR.
- Exhausted: only reliability work on that path until it recovers.

A breach of a zero-tolerance objective is always an incident with a postmortem, whatever the budget.

## Known gaps

- The alert rules aren't evaluated anywhere yet: the `obs` profile doesn't scrape the services.
  Wiring Prometheus scraping into Grafana LGTM is the next observability step.
- There is no SLI yet for the query API (planned: RED metrics on Fastify routes, p99 ≤ 300 ms).
- Objective 2 is not met at saturation on the laptop. The capacity page gives the cause (CPU-quota
  throttling at a 1-CPU limit) and the options. The decision belongs to the M5 load test on
  production-like hardware.
