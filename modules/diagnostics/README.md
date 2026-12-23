# diagnostics

Bounded context · **core domain** · owner: diagnostics team (CODEOWNERS)

## Purpose

Answers **who failed**. Every failed attempt gets exactly one fault domain (Vehicle, Charger, Power
or Service), or Unknown with the reason the evidence can't place it. It also gets a ChargeX MREC
code where one applies, a recommended next action, and an evidence bundle of the charger events that
decided it. The rules are versioned and record which version decided each case. A late fact that
changes an answer appends a revision; nothing is overwritten.

Rules: [fault-attribution spec](../../docs/specs/fault-attribution.md) · codes:
[MREC mapping](../../docs/specs/mrec-mapping.md) · decisions: ADR 0012 (rules, not a model) and
ADR 0020 (failure cases inside a per-station aggregate).

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Failure case | One failed attempt's diagnosis: its attribution, policy version, revision and evidence |
| Fault domain | Vehicle, Charger, Power or Service: who the failure belongs to. Never guessed |
| Unknown reason | Why the evidence names no single side, for example `EitherSideCanStop` or `ConflictingEvidence` |
| Attribution policy | The versioned rules (`attribution/v1`); the first rule that matches decides |
| Confidence | `direct` when the evidence names the cause; `none` for Unknown. `pattern` (across attempts) is not in v1 |
| Next action | What an operator should do: `CheckSiteSupply`, `RemoteResetThenTechnician`, `CheckAuthorization`… |
| Evidence bundle | The attempt's own charger-event seqs plus the facts the rule used. Never empty |
| Window | The facts that belong to an attempt: from its start until its EVSE is free again, plus two minutes after the decision for its own transactions |
| Station diagnosis | The `StationDiagnosis` aggregate: one station's recent facts, pending attempts and cases |

## Events

- **Consumes** `charger-events.v1` (from ocpp-ingestion) and `attempts.v1` (from charging-sessions).
  Both are keyed by station. Each is deduplicated on its own per-station `seq`.
- **Publishes** `failures.v1` through the transactional outbox, mapped in `contract-mapper.ts`:
  - `FailureClassified`: the first answer, revision 1.
  - `FailureReclassified`: a later revision, with the previous domain, rule and revision.

  Event IDs are `${chargerId}:f:${seq}`. Each carries the full failure snapshot.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `DiagnosisUnitOfWork` / `DiagnosisTransaction` | outbound | `PostgresDiagnosisStore` (the pipeline); `InMemoryDiagnosisStore` (the offline pipeline, tests). One contract suite runs against both |
| `DiagnosisReadModel` | outbound (query) | the same store; the latest revision of each failure |
| `diagnose`, `flushAll` | command | `createDiagnosisChargerEventsHandler`, `createDiagnosisAttemptsHandler`: Kafka batches in the pipeline, the same handlers offline. `flushAll` is offline only |
| `diagnosisQueries` | query | the accuracy CLI; the API later |

## Storage (schema `diagnostics`)

| Table | Holds |
|---|---|
| `station_diagnosis` | One row per station: the aggregate as JSON, with an optimistic `version` (ADR 0009) |
| `failures` | The read model: the latest revision of each failure. A projection only replaces a lower revision, so a redelivered batch can't roll an answer back. Checks: Unknown if and only if a reason; an MREC code or the reason none applies, never both; evidence never empty |
| `outbox` | `failures.v1` events, written in the same transaction as the aggregate |

**Kafka.** One consumer group, `csp-diagnostics`, reads both input topics with the range assignor,
so a station's partition on `charger-events.v1` and on `attempts.v1` goes to the same consumer
(ADR 0020). The pipeline refuses to start if the two topics' partition counts differ, because range
assignment only lines partitions up when the counts match. If they ever drift, optimistic
concurrency turns the second writer into a retry, not a lost update.

## Invariants (StationDiagnosis, ADR 0020)

1. Each charger event and each attempt event is applied at most once (one `seq` high-water mark per topic).
2. Each failed attempt gets exactly one failure case.
3. A case has one domain, or Unknown with a reason, and an MREC code or the reason none applies.
4. A case is classified once its window is complete: when charger time passes its decision plus two
   minutes, or on a flush.
5. The evidence bundle is never empty, and the case records the policy version that decided it.
6. Reclassification appends a revision. An unchanged answer emits nothing.
7. The answer depends on which facts are in the window, not on how the two topics interleave.
   Evidence is kept for 6 hours behind the slower topic, with a hard cap behind the charger's equal
   to the input topics' 30-day retention, so a consumer catching up never prunes what Kafka still holds.
   Which facts count for a case is decided by the charger-event stream alone, so a fact more than 6
   hours late counts for no case in any interleaving.

## Tests

43 policy examples, one per rule and precedence edge · 19 aggregate specs and properties: the final
answers don't depend on how the topics interleave (late facts included, some past the retention), and each failed attempt
gets one case with gapless revisions · use-case tests (outbox validated against `failures.v1`,
replay, flush, concurrency conflict) · inbound adapter tests · one store contract suite, run against
the in-memory store and real Postgres (Testcontainers): stale saves, two overlapping saves at
one version (exactly one wins), rollback of aggregate, outbox and
projection together, a projection replaced only by a later revision, and answers equal to the
in-memory oracle under reclassification and redelivery · a mixed-faults run end to end, graded
against the hidden labels · 39 hand mutations: 37 killed, 2 equivalent, and 8 reverts of review fixes,
all killed (fault-attribution spec §10).
