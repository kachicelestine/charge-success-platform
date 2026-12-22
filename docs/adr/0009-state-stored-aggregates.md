# 0009 · Aggregates stored as JSON documents with optimistic concurrency

- Status: Accepted · 2026-12-22

## Context

Aggregates (`FrameStream`, `StationActivity`, `StationHealth`) are loaded and saved whole, once per
batch per charger. Options: event sourcing, normalised tables, or a document per aggregate.

## Decision

Each aggregate is one row: `(charger_id PK, version, state jsonb)`. Create is
`INSERT … ON CONFLICT DO NOTHING` at expected version 0; update is
`UPDATE … SET version = version + 1 WHERE version = $expected`. Zero rows means a concurrency
conflict: the batch is not acknowledged and is redelivered. Read models are separate tables
projected in the same transaction.

All domain values are branded primitives, so the state serialises to JSON without mappers.

## Consequences

- Kafka already is the event log (replayable from `ocpp.frames.v1`), so event sourcing inside
  Postgres would duplicate it. Rebuilding state = replaying the topic into empty schemas.
- Schema evolution of the JSON state is a code concern: a new field needs a default on load.
  Recorded as a risk in the design doc.
- Contract tests prove create, load, conflict and rollback semantics are identical in the in-memory and Postgres stores.
