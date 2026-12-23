# 0019 · `status-observations.v1` is kept forever

- Status: Accepted · 2026-12-23
- Amends: [ADR 0016](0016-poll-log-as-outbox.md), decision 6 (30-day retention), and, for this one
  topic, [ADR 0003](0003-kafka-event-backbone.md) (retention 30 days)
- Context: status time in `charger-health` ([spec](../specs/status-time.md))

## Context

ADR 0016 gave `status-observations.v1` the same 30 days as every other topic. Its reasoning was
that the poll log, not Kafka, is the record, so the topic can always be rebuilt from the log.

Status time is the topic's first consumer, and it shows the gap in that reasoning. The decider
sends a status or a description only when it changes. Take an EVSE whose status hasn't changed in
30 days: its only status fact is in records the topic has already deleted. A consumer that starts
after that never learns the EVSE exists, although every complete poll since has listed it. That
covers a new deployment, a store rebuilt from empty, or a new status-time policy. If the status
later changes, the EVSE's description is still unknown. The consumer would notice: its first fact
isn't seq 1, which counts as a gap. But it couldn't repair the gap.

"Rebuilt from the log" holds for the topic, not for a consumer. The relay republishes the whole log
only when the topic itself is new (ADR 0016, decision 4).

## Decision

1. **`status-observations.v1` keeps its records forever** (`retention.ms = -1`). A consumer that
   starts at any time reads from seq 1, and reaches the same state as one that has run from the
   start.
2. **Retention is part of the contract.** It is set per topic in `@csp/event-contracts`
   (`TOPIC_RETENTION_MS`). The pipeline and the collector both create the topic from that setting,
   so it doesn't depend on which of them starts first. The charger topics keep 30 days.
3. **The poll log stays the record.** A topic that is lost or created again is still refilled from
   the log (ADR 0016, decision 4).
4. **A topic created earlier keeps its 30 days.** `ensureTopics` creates missing topics and doesn't
   change existing ones: the Kafka client in use has no admin call to alter configs. Change it once
   with Kafka's own tool, from the official `apache/kafka` image at the broker's version:

   ```sh
   kafka-configs.sh --bootstrap-server kafka:9092 --alter --entity-type topics \
     --entity-name status-observations.v1 --add-config retention.ms=-1
   ```

   Nothing is deleted before the topic's first records are 30 days old.

## Consequences

- **The topic grows with the facts.** Measured on the real poll logs of 2026-12-22 and 23: about
  58,000 facts and 14.5 MB of JSON. Half of that was each feed's first complete poll, then about
  10 MB a day across five feeds. That span included a power cut, so a day with full coverage
  carries more. At that rate a year is about 4 GB before the producer's LZ4 compression; the same
  JSON gzips 14 to 1.
- **A late consumer replays all of history.** The in-memory replay took under 2 seconds for 55,000
  facts. A year is roughly 15 million facts, which at that rate takes several minutes in memory.
  The Postgres path is slower and hasn't been measured at that size.
- A consumer whose first fact isn't seq 1 still counts a gap and says so. After this decision that
  means a topic created before it, or facts lost upstream.

## Alternatives considered

- **Bootstrap the consumer from the collector's poll log, then switch to the topic.** This is
  correct, and the aggregate drops facts it already has by `seq`, so the switch is seamless. But it
  couples the pipeline to the collector's disk: a shared volume locally, shared storage in a cloud.
  It also makes the log a second interface to keep stable.
- **A compacted snapshot topic beside the change topic**, holding the latest state per feed and
  EVSE. Its size is bounded, but it is a second contract, and a consumer has to join the snapshot
  and the stream at a consistent `seq`. That is worth it only once the change topic is too big to
  replay.
- **Have the producer resend unchanged statuses now and then** (a heartbeat fact). This bounds how
  far back a consumer must read. But it changes the decider and the contract, and every consumer
  would have to treat a repeat as no change.
