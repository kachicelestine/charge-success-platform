# GatewayAddedLatencyHigh

**Meaning.** For 10 minutes, the gateway's p99 time per frame (relay, then mirror) plus its p99
event-loop delay has exceeded 20 ms. That sum bounds what the gateway adds to charger↔CSMS
traffic (see [slo.md](../slo.md)).

**Impact.** OCPP calls take longer. Most charger time-outs are tens of seconds, so 20 ms is far from
breaking charging, but it signals saturation before it becomes an outage.

## Diagnose
1. Which part grew? Compare `csp_gateway_frame_handler_ms` (per-frame work) with
   `csp_gateway_event_loop_delay_ms` (queueing). A high loop delay with a normal handler time means
   the process is saturated.
2. CPU: `docker stats` for the gateway. At its CPU limit, the instance is out of headroom.
3. Load: `rate(csp_gateway_frames_total[5m])` and `csp_gateway_connections`. Is this a reconnect
   storm? Look at `csp_gateway_connections_total{outcome}`.
4. The WAL: a large `csp_gateway_wal_backlog_bytes` means the shipper is reading heavily alongside
   new writes.

## Mitigate
- Add gateway instances (scale out). Connections spread as chargers reconnect.
- During a reconnect storm, let it settle. Chargers back off on their own.

## Follow up
- Record the frames-per-second and connection counts at the time in [capacity.md](../capacity.md).
