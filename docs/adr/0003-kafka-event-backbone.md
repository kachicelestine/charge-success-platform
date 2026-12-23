# 0003 · Kafka (KRaft) as the event backbone, keyed by charger

- Status: Accepted · 2026-12-22 · retention of `status-observations.v1` amended by [ADR 0019](0019-status-observations-kept-forever.md)

## Context

Mirrored frames must be replayable (reprocessing after a policy change, new consumers, incident
analysis), ordered per charger, and buffered when consumers are slow.

## Options

Kafka 4 (KRaft) · Redpanda · RabbitMQ · Postgres as a queue.

## Decision

Apache Kafka 4.x in KRaft mode (`apache/kafka-native` locally), client `@confluentinc/kafka-javascript`
(librdkafka, Confluent-maintained). Every topic is keyed by `chargerId`, so one charger's events
stay ordered in one partition and have a single writer downstream.

- Producers are idempotent with `acks=all`; consumers commit offsets only after the batch's
  transaction commits (at-least-once; ADR 0006 makes the effect exactly-once).
- Topics are created by the pipeline from the contract catalogue; broker auto-creation is off.
- Retention 30 days locally; production retention follows the replay window in `docs/capacity.md`.

## Consequences

- RabbitMQ was rejected (no replay); Redpanda would work but is less recognisable; Postgres-as-queue does not replay cheaply.
- The Kafka client is a native module: see ADR 0004 for the runtime spike and the lazy-loading rule.
