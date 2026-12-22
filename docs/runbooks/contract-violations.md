# ContractViolations

**Meaning.** Messages on a topic failed validation against their JSON Schema contract
(`packages/event-contracts`). The consumer counts them, logs them and skips them, so the pipeline
keeps moving.

**Impact.** The skipped facts are missing from metrics. Something upstream is publishing a shape the
contract doesn't allow.

## Diagnose
1. Which topic? The `topic` label. Read the pipeline logs for the validation errors.
2. Was anything deployed recently? A producer that changed shape without a contract change got past
   `pnpm contracts:check`. Find out how.
3. Is the producer one of ours? Only the gateway (`ocpp.frames.v1`) and our outboxes write these
   topics.

## Mitigate
- Roll back the producer. The skipped messages are still in Kafka. After the fix, replay them by
  resetting that consumer group to just before the first violation. Processing is idempotent
  (ADR 0006), so a replay is safe.

## Follow up
- Add a contract test that would have caught it. A breaking change needs a new `.v2` topic, never an
  edit to `.v1`.
