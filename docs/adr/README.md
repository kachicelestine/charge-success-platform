# Architecture decision records

MADR format. Accepted ADRs are immutable: a change of mind is a new ADR that supersedes the old one.

| # | Decision | Status |
|---|---|---|
| [0001](0001-csms-agnostic-in-path-gateway.md) | A CSMS-agnostic, in-path, fail-open OCPP gateway | Accepted |
| [0002](0002-modular-monolith.md) | Modular monolith: bounded contexts as modules, few deployables | Accepted |
| [0003](0003-kafka-event-backbone.md) | Kafka (KRaft) as the event backbone, keyed by charger | Accepted |
| [0004](0004-node-26-runtime.md) | Node 26 LTS, after a native-module spike | Accepted |
| [0005](0005-typescript-without-a-build-step.md) | TypeScript without a build step; package exports instead of project references | Accepted |
| [0006](0006-exactly-once-effect.md) | Exactly-once effect: sequence high-water marks + transactional outbox | Accepted |
| [0007](0007-wal-durability.md) | What "acknowledged" means for mirrored frames (the gateway WAL) | Accepted |
| [0008](0008-per-station-aggregates.md) | Attempts and sessions live in a per-station aggregate | Accepted |
| [0009](0009-state-stored-aggregates.md) | Aggregates stored as JSON documents with optimistic concurrency | Accepted |
| [0010](0010-supply-chain-and-build-scripts.md) | Supply chain: pnpm build scripts off, release-age gate, pinned images | Accepted |
| [0011](0011-task-runner-fallback.md) | Task runner falls back to pnpm when Turborepo cannot run | Accepted |
| [0012](0012-attribution-by-rules-not-a-model.md) | Fault attribution by versioned rules, not a learned model | Accepted |
| [0013](0013-vehicle-ids-pseudonymised-where-frames-enter.md) | Vehicle IDs are pseudonymised where frames enter, and never stored | Accepted |
| [0014](0014-open-data-collection.md) | Open-data collection: real UK feeds, archive first (the M2 open-data gate passed) | Accepted |
| [0015](0015-payment-assurance-audits-never-bills.md) | Payment assurance audits payments against attempts, and never moves money | Accepted |
| [0016](0016-poll-log-as-outbox.md) | Publishing open-data facts: the poll log is the outbox | Accepted |
| [0017](0017-eu-afir-datex2-source.md) | EU AFIR data: DATEX II from a national access point | Accepted |
| [0018](0018-unreached-polls-do-not-back-off.md) | Polls that never reach the server don't back off (amends 0014) | Accepted |
| [0019](0019-status-observations-kept-forever.md) | `status-observations.v1` is kept forever (amends 0016) | Accepted |
| [0020](0020-failure-cases-in-a-per-station-aggregate.md) | Failure cases live in a per-station aggregate | Accepted |
| [0021](0021-per-session-power-summaries-on-signals-v1.md) | Power signals: one summary per session, from charger-health, on `signals.v1` | Accepted |
| [0022](0022-diagnostics-waits-for-supply-verdicts.md) | Diagnostics waits for a session's supply verdict, and a late verdict reclassifies | Accepted |
| [0023](0023-nevi-exclusions-from-outage-segments.md) | NEVI exclusions: outage segments from charger-health, joined to failure cases at query time | Accepted |
| [0024](0024-a-real-charger-stack-in-ci.md) | A real charger stack in CI: EVerest behind the gateway, CitrineOS as the CSMS | Accepted |
