# 0006 · Exactly-once effect: sequence high-water marks + transactional outbox

- Status: Accepted · 2026-12-22

## Context

Every hop is at-least-once: the gateway WAL re-ships after a crash, relays re-publish after a
crash, Kafka redelivers uncommitted batches, chargers retransmit. The product's promise is "no
attempt is ever double-counted", so duplicates must have no effect.

## Decision

1. **Per-key sequence numbers, assigned once, at the source of each stream.**
   - The gateway assigns a gap-free `seq` per connection (`ocpp.frames.v1`).
   - ocpp-ingestion assigns a gap-free `seq` per charger to every charger event it emits.
   - charging-sessions numbers its output events per station.
2. **High-water marks in the aggregate.** Each aggregate stores the last `seq` it applied; anything
   at or below it is a replay and changes nothing. The mark is saved in the same transaction as the
   state, so the dedupe is exactly as durable as the effect.
3. **Transactional outbox.** Integration events are inserted in the same transaction as the
   aggregate and published afterwards by a relay. Exactly one relay per schema leads (a
   session-scoped `pg_try_advisory_lock`), reading in id order, so per-key order survives any
   number of replicas.
4. **Deterministic IDs** (`${chargerId}:${seq}`, `${chargerId}:out:${seq}`), so a consumer
   without its own high-water mark can still deduplicate on ID.
5. **Optimistic concurrency** (`version`) fences a zombie consumer that lost its partition.

## Consequences

- Effects are exactly-once without distributed transactions or Kafka transactions.
- A gap in a sequence is detectable and is reported (`MirrorGapDetected`, `SequenceGapDetected`), never hidden.
- Verified by property tests (replays, retransmissions; 200 runs each), redelivery tests on every
  store (in-memory and Postgres), and the relay failover test (`packages/platform/test/postgres.int.test.ts`).
