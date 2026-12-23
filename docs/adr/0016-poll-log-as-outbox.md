# 0016 · Publishing open-data facts: the poll log is the outbox

- Status: Accepted · 2026-12-22 · decision 6 (retention) amended by [ADR 0019](0019-status-observations-kept-forever.md)
- Context: [ADR 0014](0014-open-data-collection.md) decision 7; [ADR 0006](0006-exactly-once-effect.md) (the outbox for the charger topics); [design doc 0002](../design/0002-m2-why-charging-fails.md) §3

## Context

The collector keeps every fact about the real feeds in its poll log (ADR 0014). `charger-health`
needs them as an integration event to compute regulation 7 reliability and the data-quality report
(slice 2). Two constraints shape how they get there:

- **Collection must not depend on the broker.** A missed poll can't be recovered: the feed has
  moved on. On the development laptop the core stack, Kafka included, is often stopped while the
  collector runs.
- **There is no database to put an outbox in.** ADR 0006's transactional outbox writes the event in
  the same transaction as the state. The collector's state *is* its log.

## Decision

1. **The poll log is the outbox.** A fact is appended and fsynced first; a relay publishes it
   afterwards. A broker that is down delays publishing, never collection: polls go on, facts wait
   in the log, and the relay catches up in order when the broker returns, retrying with
   exponential backoff (5 s doubling to 5 min). With `KAFKA_BROKERS` empty the collector only
   collects. Compose sets it without `depends_on`, so the collector starts without the core stack.
2. **At least once, with deterministic ids.** Each fact keeps the poller's gap-free per-feed `seq`,
   and the event id is `<feedId>:<seq>`. The topic is keyed by `feedId`, so one feed's facts are
   totally ordered. Consumers drop anything at or below their high-water mark (ADR 0006,
   decision 2) and treat a jump in `seq` as a gap.
3. **A checkpoint per feed, written after the publish.** `published/<feed>.json` holds the newest
   `seq` the broker acknowledged (idempotent producer, `acks=all`), replaced atomically after each
   batch of up to 1,000 facts. A crash between a publish and its checkpoint re-sends that batch; it
   never skips one. A checkpoint ahead of the log stops the relay: the log lost facts it had
   acknowledged, which is for a person to look at.
4. **The checkpoint names the topic it was written for.** It stores the topic's id (KIP-516), which
   changes when the topic is deleted and created again. `make reset` deletes Kafka's volume but
   not the open-data volume, so without this the checkpoint would claim facts a new, empty topic
   never received. On a mismatch the relay logs it and publishes the whole log again. If the
   topic is missing, the collector creates it with the settings the pipeline uses, so publishing
   never waits for the pipeline.
5. **Only acknowledged facts leave.** The relay reads the log while the poller appends to it, so:
   - reading never changes the log. A half-written last line is skipped, and only the writer's
     start-up cuts it off. Before this, a reader repaired the file itself, which, while an append
     was in progress, would have cut the new line in two;
   - the relay stops at the `seq` the poller has acknowledged. An append whose fsync fails is cut
     back, so a fact read before its append returned could be one the log then loses.
6. **The contract maps the domain facts; it doesn't expose them.** `status-observations.v1` has five
   variants, one per fact, with times as ISO 8601. A status the OCPI list doesn't know travels raw as
   `Unrecognised`, and the enumerations are extensible, for tolerant readers. The mapping lives in
   an outbound adapter, so refactoring the domain doesn't break a consumer. Retention is 30 days.
   The log, not Kafka, is the record: the topic can always be rebuilt from it.

## Consequences

- Consumers must deduplicate by `seq`. Crashes, broker timeouts and a recreated topic all re-send.
- A feed's first catch-up sends its whole history. Measured on 2026-12-22 against the local broker,
  with a copy of the real log: 15,045 facts from four feeds in about 2 s. All of them were read back
  valid against the contract, correctly keyed, and numbered 1 to N per feed with no gap, repeat or
  reordering. A restart re-sent nothing. After the topic was deleted, the relay noticed the new topic
  id and republished all 15,045.
- One relay per feed runs inside the collector, under the log's single-writer rule (ADR 0014). Two
  collectors on one volume are still not supported.
- Publishing adds a metadata request per poll per feed, to check the topic's id. At these intervals
  (5 to 15 minutes) that costs nothing worth measuring.

## Alternatives considered

- **Publish inside the poll, before acknowledging it.** It ties collection to the broker, which is
  what decision 1 rules out.
- **Kafka transactions, or reading the topic's tail to find what was published.** Either makes the
  topic itself the checkpoint, so a reset can't fool it. But both need more broker machinery than
  a file holding a number and a topic id, and the id already catches a reset.
- **A database outbox for the collector.** It adds a second copy of every fact, and a second
  dependency, for an append-only stream the log already orders.
