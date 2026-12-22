# 0001 · A CSMS-agnostic, in-path, fail-open OCPP gateway

- Status: Accepted · 2026-12-22

## Context

To measure what drivers experience we need every OCPP frame between a charger and its CSMS, in
order, with receive times. Operators run many different CSMSs and will not replace them for an
analytics product. Some will not put anything in the charging path at all.

## Options

1. **In-path WebSocket proxy** in front of any CSMS. Sees everything, in order, live.
2. CSMS plugin or log export. Coupled to one CSMS; logs are lossy and late.
3. OCPI only. Session-level, no attempts that never became a transaction: blind to the failures that matter.

## Decision

Option 1, with option 2/3 as a later out-of-path mode for operators who refuse anything in-path.
The gateway is transparent: the upstream CSMS chooses the subprotocol and authenticates the charger
(the `Authorization` header is forwarded); the gateway relays frames byte for byte.

**Fail-open for traffic.** Mirroring is a non-blocking side effect performed *after* relaying a
frame. Kafka, Postgres or the pipeline being down never delays or drops charger traffic: frames go
to a bounded local WAL (ADR 0007), and anything that cannot be buffered becomes an explicit
`MirrorGap` record. The gateway's readiness never depends on Kafka.

## Consequences

- The gateway has the strictest availability profile, so it is its own deployable (ADR 0002).
- Graceful drain spreads disconnects (close code 1012) so a deploy never causes a reconnect storm.
- Security profiles 2/3 (TLS, client certificates) terminate here in M4; until then the gateway passes credentials through.
- Validated by `apps/gateway/test/proxy.test.ts`: subprotocol negotiation, auth pass-through,
  401/502 propagation, relaying while the mirror refuses everything, close propagation and drain.
