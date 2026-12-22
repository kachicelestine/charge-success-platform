# Capacity on the development laptop

Measured 2026-12-22. Simulated data. One run on one machine. This page records how the stack
behaves under load and where it saturates on the laptop tier. It is not a production capacity
plan; that comes from the M5 load test at 10k chargers on production-like hardware.

## Summary

- The core stack idles at about **580 MiB** of memory in total, about 13 times under its limits.
  Memory isn't the constraint on this machine; CPU is.
- The 40-charger, 14-day baseline drove **540 mirrored records/s** (270 CALL/s) through the gateway
  for 216 s, with **no loss**: 116,484 records acknowledged, shipped and stored, gap-free. All 4,054
  attempts were identical between the live API and a replay of the stored evidence.
- At that rate the **gateway and the pipeline both reached their 1-CPU limits**. The kernel then
  throttled them (CPU quota), and the throttling sets the tail latency:
  - the gateway's event-loop delay p99 was about 43 ms, over the 20 ms SLO;
  - the ingestion hop fell about 5 s behind (p50), and caught up after the burst.
- The next capacity decision: give the gateway CPU without a hard quota (pinned cores, `cpuset`)
  and measure again. Recorded as an open item, below.

## Setup

| | |
|---|---|
| Machine | Intel i5-7300U (2 cores, 4 threads), 32 GB. Docker Desktop on WSL2 with 4 CPUs and 23.5 GiB |
| Stack | Compose core profile at the laptop-tier limits in `infra/compose/compose.yaml` (gateway, pipeline, Kafka and Postgres 1 CPU each) |
| Isolation | A throwaway Compose project (`csp-cap`) with its own volumes, so the measurement didn't mix with demo data |
| Load | `node scenarios/src/cli/live.ts baseline --seed=42`: 40 virtual chargers (half OCPP 1.6, half 2.0.1), 8 played at a time, each sending a call and awaiting the reply. It ran on the Windows host and shared the same 4 threads |
| Sampling | `docker stats` every 2 s (36 samples during the run). Each service's Prometheus metrics, and the kernel's cgroup `cpu.stat`, read after the run |

## Idle footprint

| Service | Memory | Limit |
|---|---|---|
| Kafka (`kafka-native`) | 210 MiB | 1.5 GiB |
| Postgres + TimescaleDB | 105 MiB | 3 GiB |
| web | 61 MiB | 768 MiB |
| api | 59 MiB | 512 MiB |
| stub-csms | 56 MiB | 256 MiB |
| pipeline | 51 MiB | 1 GiB |
| gateway | 41 MiB | 512 MiB |
| **Total** | **≈ 583 MiB** | 7.5 GiB |

## Under load (216 s, 540 records/s)

| Service | CPU average | CPU p95 | CPU max | Memory max | Throttled by the CPU quota |
|---|---|---|---|---|---|
| pipeline | 80% | 109% | 114% | 122 MiB | 681 periods, 26.4 s in total (≈ 39 ms each) |
| gateway | 61% | 96% | 104% | 75 MiB | 430 periods, 12.3 s in total (≈ 29 ms each) |
| Postgres | 51% | 77% | 90% | 205 MiB | 293 periods, 10.1 s |
| Kafka | 29% | 40% | 43% | 259 MiB | 54 periods, 0.8 s |
| stub-csms | 24% | 32% | 35% | 62 MiB | — |
| web · api | 15% · 8% | 59% · 32% | 70% · 44% | 90 · 75 MiB | — |
| **Stack** | **267%** of 400% | | 354% | | |

100% means one CPU. The throttling counters are cumulative since container start, but the idle
periods before and after the run contribute little.

### Latency the gateway adds

| Measure | Value | Source |
|---|---|---|
| Time per frame in the handler (relay, then mirror), median | ≤ 0.25 ms | `csp_gateway_frame_handler_ms` |
| Handler mean · p90 · p99 · p99.9 | 0.5–0.8 ms · ≤ 1–2 ms · 10–20 ms · ≤ 50 ms | same (bucket bounds) |
| Event-loop delay p99, median of 5-s intervals · worst | 43 ms · 71 ms | `csp_gateway_event_loop_delay_ms` |
| Event-loop delay p99 at idle | about 2 ms | same |

The median frame costs a fraction of a millisecond. The tail comes from waiting: a throttled
container is paused until the next 100 ms period, and the measured stalls average 29 ms. That is the
size of the p99 loop delay.

**Client-side round trips**, the same 58,267 calls played straight at the stub CSMS and through the
gateway:

| Path | Duration | Rate | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| Driver → stub CSMS (no gateway; the rest of the stack idle) | 162 s | 359 CALL/s | 4.3 ms | 90.0 ms | 99.5 ms | 268 ms |
| Driver → gateway → stub CSMS (whole stack working) | 216 s | 270 CALL/s | 14.5 ms | 85.5 ms | 127.4 ms | 424 ms |

Both paths show a p95 near 90 ms with no gateway involved in the first. That is Docker Desktop's
Windows port forwarder, which is why the latency SLI is measured inside the gateway. The difference
between the two rows (+10 ms at p50, +28 ms at p99) combines the gateway's work with CPU contention
from the pipeline, Postgres and Kafka on the same 4 threads.

### Pipeline freshness

| Consumer group | Records | Lag p50 | p90 | p99 | Batch time, mean |
|---|---|---|---|---|---|
| ocpp-ingestion | 116,484 | ≤ 5 s | ≤ 10 s | ≤ 10 s | 355 ms |
| charging-sessions | 68,652 | ≤ 100 ms | ≤ 250 ms | ≤ 1 s | 154 ms |
| charger-health | 68,652 | ≤ 100 ms | ≤ 250 ms | ≤ 500 ms | 148 ms |

Ingestion is the pipeline's bottleneck. It writes every frame to the evidence hypertable and saves
one aggregate per charger per batch. At one throttled CPU it sustained less than the 540 records/s
offered, and caught up within 73 s of the burst ending (when `verify` found the API stable).
Downstream hops stayed well inside the 5-s SLO.

## Storage

| | |
|---|---|
| Evidence (`ingestion.frames` hypertable, indexes included) | 57 MB for 116,484 records: **about 490 bytes a record** |
| Database total after the run | 71 MB |
| Aggregate state per charger | FrameStream 11.2 KB · StationActivity 1.4 KB · StationHealth 0.35 KB |

At this run's traffic shape (208 records per charger-day), evidence grows by about 100 KB per
charger-day. A fleet of 1,000 chargers would add about 3 GB a month before compression. TimescaleDB
compression and a retention policy are open items (see the design doc's privacy section).

## What one laptop run does and doesn't tell us

- **Throughput was driven, not searched for.** Eight sequential callers set the offered rate. The
  stack was already saturating at that rate (CPU quotas, ingestion lag), so 540 records/s is close
  to the laptop's practical ceiling with these limits. It isn't a ceiling under other limits.
- **Connection scale was not tested.** Only 8 connections were open at a time. Memory and CPU per
  connection at 10k connections is the M5 test.
- **In charger terms (derived, not measured):** assume a busy charger with two connectors charging,
  meter values every 60 s, a heartbeat every 5 minutes, and every message answered. That is about
  0.07 records/s, so 540 records/s is about 7,000 such chargers. A typical charger is idle most of
  the day and sends far less.

## Open items

1. **The gateway's CPU policy.** A hard CPU quota trades tail latency for isolation. Measure the
   gateway with `cpuset` pinning and no quota (pinning is already the plan for latency
   tests), and with a 2-CPU limit, then decide. This needs a larger machine or the M5 environment,
   because the laptop's load generator shares its 4 threads.
2. **Ingestion throughput.** Profile a batch: hypertable insert versus aggregate save versus JSON.
   Candidates are multi-row inserts and larger batches per charger.
3. **The load generator moves off the measured host** for M5, so it doesn't compete for the CPU it
   measures.

## Reproduce

```bash
cd infra/compose
docker compose -p csp stop                         # keep the demo stack's data; free the ports
docker compose -p csp-cap --profile core up -d --wait
cd ../..
node scenarios/src/cli/live.ts baseline --seed=42  # through the gateway
node scenarios/src/cli/verify.ts baseline --seed=42
node scenarios/src/cli/live.ts baseline --seed=42 --gateway=ws://localhost:10020/ocpp --no-manifest   # straight to the stub CSMS
cd infra/compose
docker compose -p csp-cap --profile core down --volumes   # throwaway project only
docker compose -p csp --profile core start
```

Sample `docker stats` and `/metrics` (gateway on port 10001, pipeline on 10002) while it runs. Read
`/sys/fs/cgroup/cpu.stat` inside each container afterwards for throttling.
