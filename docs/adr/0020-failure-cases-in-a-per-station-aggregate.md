# 0020 · Failure cases live in a per-station aggregate

- Status: Accepted · 2026-12-23

## Context

The domain sketch had `FailureCase` as its own aggregate, one per failed attempt, created by a
`ClassifyFailure` command. Building it showed that a case can't be decided from the attempt alone:

- Its answer depends on the **station's facts around the attempt**: its EVSE's statuses, its
  transactions' stop reasons, station-wide boots and operator commands. Those arrive on
  `charger-events.v1`, not with the attempt.
- The attempt (`attempts.v1`) and its evidence (`charger-events.v1`) arrive on **two topics** with no
  ordering between them. Either can be first, and an offline charger's events can arrive hours late.
- A **late fact** can change an answer already given, which must append a revision.

A per-attempt aggregate would need the station's recent facts copied into each case, or a lookup
into another store inside the decision, and something to route late facts to every case they
touch.

## Decision

`StationDiagnosis` (diagnostics) is the aggregate root, one per station (`chargerId`), mirroring
`StationActivity` (ADR 0008). It holds the station's recent facts, the failed attempts waiting for
their window to complete, and the classified cases still open to reclassification. Failure cases
are entities inside it, referenced elsewhere by attempt ID.

- Each topic has its own `seq` high-water mark, so each event is applied once.
- A case is classified when the station's charger-event time passes its decision plus two minutes,
  or on a flush.
- Facts and cases are kept for 6 hours behind the slower of the two topics, with a cap behind the
  charger's own events equal to the input topics' 30-day retention. A pending attempt's window is
  never pruned. An attempt whose facts were pruned is Unknown with `EvidenceExpired`.
- Which facts count for a case is decided by the charger-event stream alone: a fact counts if it
  arrived before charger time completed the window, or while the whole window was still within the
  retention. A later fact counts for no case, whichever topic was ahead.
- The aggregate is stored as a JSON document with optimistic concurrency (ADR 0009). Its outbox
  publishes `failures.v1`.

## Consequences

- Both input topics are keyed by station. With the same partition count on both (co-partitioned),
  one consumer owns a station on both topics, so the aggregate has a single writer and never
  contends. The Kafka wiring in slice 4b must check the partition counts match; optimistic
  concurrency catches it if they don't.
- Answers don't depend on how the two topics interleave, which a property test checks with random
  interleavings and late facts.
- Size is bounded by the retention, not by policy limits: normally a station's facts for 6 hours
  behind the slower topic. While attempts lag, a station holds every fact since the oldest attempt
  still to come, up to the 30-day cap. A cap shorter than the topics' retention would turn a
  consumer catching up into `EvidenceExpired` answers, which a replay with attempts 14 days behind
  showed. That replay's largest station was 115 KB of JSON.
- One transaction changes one aggregate. Supersedes the per-attempt `FailureCase` aggregate of the
  domain sketch.
