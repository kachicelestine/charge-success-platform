# diagnostics

Bounded context · **core domain** · owner: diagnostics team (CODEOWNERS)

## Purpose

Answers **who failed**. Every failed attempt gets exactly one fault domain (Vehicle, Charger, Power
or Service), or Unknown with the reason the evidence can't place it. It also gets a ChargeX MREC
code where one applies, a recommended next action, and an evidence bundle of the charger events that
decided it. The rules are versioned and record which version decided each case. A late fact that
changes an answer appends a revision; nothing is overwritten.

Since `attribution/v2` it also reads charger-health's supply verdicts, so a driver turned away by a
drained site battery is blamed on the power rather than the charger. That answer is inferred across
sessions, and says so (`confidence: pattern`).

Rules: [fault-attribution spec](../../docs/specs/fault-attribution.md) · codes:
[MREC mapping](../../docs/specs/mrec-mapping.md) · decisions: ADR 0012 (rules, not a model) and
ADR 0020 (failure cases inside a per-station aggregate) and ADR 0022 (waiting for supply verdicts).

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Failure case | One failed attempt's diagnosis: its attribution, policy version, revision and evidence |
| Fault domain | Vehicle, Charger, Power or Service: who the failure belongs to. Never guessed |
| Unknown reason | Why the evidence names no single side, for example `EitherSideCanStop` or `ConflictingEvidence` |
| Attribution policy | The versioned rules (`attribution/v2` live; `attribution/v1` kept for comparison); the first rule that matches decides |
| Confidence | `direct` when the attempt's own evidence names the cause; `pattern` when a supply verdict, read across sessions, decides (v2's rule 11a); `none` for Unknown |
| Supply verdict | charger-health's judgement of what the site could give one session (`Full` … `Exhausted`, `Unknown`), matched to its transaction end by that end's `seq` |
| Waiting for supply | A failed attempt whose transaction ended waits for that session's verdict, up to 10 minutes of charger time, then is decided anyway |
| Next action | What an operator should do: `CheckSiteSupply`, `RemoteResetThenTechnician`, `CheckAuthorization`… |
| Evidence bundle | The attempt's own charger-event seqs plus the facts the rule used. Never empty |
| Window | The facts that belong to an attempt: from its start until its EVSE is free again, plus two minutes after the decision for its own transactions |
| Station diagnosis | The `StationDiagnosis` aggregate: one station's recent facts, pending attempts and cases |

## Events

- **Consumes** `charger-events.v1` (from ocpp-ingestion), `attempts.v1` (from charging-sessions)
  and `signals.v1` (from charger-health; only `SessionPowerSummarised` is read, other types are
  skipped). All three are keyed by station. Each is deduplicated on its own per-station `seq`.
- **Publishes** `failures.v1` through the transactional outbox, mapped in `contract-mapper.ts`:
  - `FailureClassified`: the first answer, revision 1.
  - `FailureReclassified`: a later revision, with the previous domain, rule and revision.

  Event IDs are `${chargerId}:f:${seq}`. Each carries the full failure snapshot.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `DiagnosisUnitOfWork` / `DiagnosisTransaction` | outbound | `PostgresDiagnosisStore` (the pipeline); `InMemoryDiagnosisStore` (the offline pipeline, tests). One contract suite runs against both |
| `DiagnosisReadModel` | outbound (query) | the same store; the latest revision of each failure, and their counts by domain and rule (the attribution report, counted in the store) |
| `diagnose`, `flushAll` | command | `createDiagnosisChargerEventsHandler`, `createDiagnosisAttemptsHandler`, `createDiagnosisSignalsHandler`: Kafka batches in the pipeline, the same handlers offline. `flushAll` is offline only |
| `diagnosisQueries` | query | the accuracy CLI; the API (`/v1/failures`, `/v1/fleet/attribution`) |

## Storage (schema `diagnostics`)

| Table | Holds |
|---|---|
| `station_diagnosis` | One row per station: the aggregate as JSON, with an optimistic `version` (ADR 0009) |
| `failures` | The read model: the latest revision of each failure. A projection only replaces a lower revision, so a redelivered batch can't roll an answer back. Checks: Unknown if and only if a reason; an MREC code or the reason none applies, never both; evidence never empty |
| `outbox` | `failures.v1` events, written in the same transaction as the aggregate |

**Kafka.** One consumer group, `csp-diagnostics`, reads all three input topics with the range
assignor, so a station's partition on `charger-events.v1`, `attempts.v1` and `signals.v1` goes to
the same consumer (ADR 0020, ADR 0022). The pipeline refuses to start if the three topics' partition
counts differ, because range assignment only lines partitions up when the counts match. If they ever drift, optimistic
concurrency turns the second writer into a retry, not a lost update.

## Invariants (StationDiagnosis, ADR 0020 and ADR 0022)

1. Each charger event, attempt event and supply verdict is applied at most once (one `seq`
   high-water mark per topic); the first verdict for a transaction end wins.
2. Each failed attempt gets exactly one failure case.
3. A case has one domain, or Unknown with a reason, and an MREC code or the reason none applies.
4. A case is classified once its window is complete: when charger time passes its decision plus two
   minutes, or on a flush. Under v2, a case whose transaction ended also waits for that session's
   supply verdict, up to 10 more minutes; a verdict that comes later re-runs the rules and appends a
   revision only if the answer changes.
5. The evidence bundle is never empty, and the case records the policy version that decided it.
6. Reclassification appends a revision. An unchanged answer emits nothing.
7. The answer depends on which facts and verdicts are in the window, not on how the three topics
   interleave. Evidence is kept for 6 hours behind the slower topic, with a hard cap behind the
   charger's equal to the input topics' 30-day retention, so a consumer catching up never prunes what
   Kafka still holds. A case still waiting for its verdict holds the prune horizon at its start, up
   to the same cap. Which facts count for a case is decided by the charger-event stream alone, so a
   fact more than 6 hours late counts for no case in any interleaving.
8. A verdict is matched to the transaction end it summarises by that end's `seq`, never by
   transaction ID or arrival, so it counts for a case exactly when its transaction end does.

## Tests

61 policy examples and properties, one per rule and precedence edge, and v2 differing from v1 only
where its pattern rule decides · 10 tests of the attribution types · 6 of the MREC tables, which
must equal the tables in the mapping spec · 47 aggregate specs and properties, the window's and the
prune horizon's edges and a charger clock at 1970 included: the final answers don't depend on
how the three topics interleave (late facts and late verdicts included, some past the retention),
each failed attempt gets one case with gapless revisions, and a waiting case holds its evidence
until charger time passes the cap · use-case tests (outbox validated against `failures.v1`,
replay, flush, concurrency conflict) · inbound adapter tests, including a verdict added to the contract later reading as `Unknown` · one store contract suite, run against
the in-memory store and real Postgres (Testcontainers): supply verdicts and waits kept across a save,
stale saves, two overlapping saves at
one version (exactly one wins), rollback of aggregate, outbox and
projection together, a projection replaced only by a later revision, and answers equal to the
in-memory oracle under reclassification and redelivery · a Postgres test that a row saved before
slice 4d loads with defaults and diagnoses on · mixed-faults and power-limited runs end
to end, graded against the hidden labels, including verdicts delivered after everything else ·
mutation testing of the whole domain with Stryker (`pnpm mutation`, run by CI on every PR, which
fails below 80%): 93.76% to 93.97% from run to run, with each of the 59 survivors accounted
for; before Stryker, 39 hand mutations and 8 reverts of review fixes (fault-attribution spec §10).
