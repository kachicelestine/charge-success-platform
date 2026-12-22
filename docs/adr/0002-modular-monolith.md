# 0002 · Modular monolith: bounded contexts as modules, few deployables

- Status: Accepted · 2026-12-22

## Context

The domain has seven bounded contexts (docs/domain/context-map.md). A service per context would multiply
deployments, network hops and failure modes for one engineer and a 4-thread laptop, with no
scaling or isolation need to justify it yet.

## Decision

Modules are the unit of design; deployables are the unit of operation.

- Each context is a workspace package under `modules/` with domain, application and adapters
  layers, one public entry point (`src/index.ts`), its own Postgres schema, consumer group and outbox.
- Contexts talk only through versioned topics (or another module's public application API).
- Deployables are composition roots under `apps/`: `gateway` (in the charging path), `pipeline`
  (ingestion, charging-sessions, charger-health consumers and relays), `api`, `web`, and later
  `dispatch-worker` (Temporal). A module moves to its own deployable only for a different
  availability, scaling or security profile, recorded in a new ADR.

## Consequences

- Boundaries are enforced by dependency-cruiser and two fitness scripts in CI, not by the network.
- Splitting a context out later is a wiring change: it already owns its schema, topics and consumer group.
- The pipeline scales horizontally by Kafka partitions (key = chargerId); each context's consumer
  group is independent, so a slow context never blocks another.
