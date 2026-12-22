# GatewayDown

**Meaning.** A gateway instance has stopped answering metric scrapes for a minute.

**Impact.** Chargers connected through that instance are disconnected. OCPP chargers reconnect on
their own with back-off, to another instance if there is one behind the load balancer. Frames
already acknowledged in its WAL are safe on the WAL volume and ship when it comes back.

## Diagnose
1. Is it running? `docker compose -p csp ps gateway` (hosted: the task or pod status).
2. Why did it stop? `docker compose -p csp logs --tail=200 gateway`. Look for:
   - `WAL` errors: disk full or permission problems on `/var/lib/csp/wal`;
   - an uncaught exception, which is a bug: capture the stack.
3. Is it up but unhealthy? `curl -s localhost:10001/readyz` and `curl -s localhost:10001/metrics | grep connections`.

## Mitigate
- Restart it: `docker compose -p csp up -d gateway`. On boot the WAL truncates any torn tail
  (records that were never acknowledged) and the shipper resumes from its checkpoint.
- If the WAL volume is full or broken, **don't delete it** while it still holds unshipped records.
  Give it more space, or move it, so the shipper can drain it.

## Follow up
- Any crash is a bug ticket with the stack trace.
- Check charger reconnect behaviour: `csp_gateway_connections_total{outcome}` around the incident.
