# Design doc 0001 · Charge Success Platform

| | |
|---|---|
| Author | Kachi Celestine |
| Status | **M1 implemented** (gateway, ingestion, attempts and sessions, NEVI uptime, dashboard). **M2 in progress** ([design doc 0002](0002-m2-why-charging-fails.md)). M3–M5 designed here, not built. |
| Last updated | 2026-12-22 |
| Decisions | [ADRs 0001–0011](../adr/README.md) · Specs: [FTCSR](../specs/metric-ftcsr.md), [NEVI uptime](../specs/nevi-uptime.md) · M2 plan: [design doc 0002](0002-m2-why-charging-fails.md) · [Threat model](../threat-model.md) |

All data in this project is simulated and labelled as such. No operator, OEM or customer data is
used, and no relationship with any of them is implied.

## 1. Context

Public EV chargers report 98.7–99.9% uptime, yet only about 71% of charging attempts succeed
(ChargerHelp 2025, 100,000+ sessions). Uptime asks "was the charger online?" Drivers ask "did I
get charged?" These are different questions, and most failures fall in the gap between them:
- the card was rejected;
- the CSMS never answered;
- the connector faulted after plug-in;
- the session stopped after 40 seconds.

Many of these never create an OCPP transaction, so transaction-based reporting can't see them.

Regulators already measure something close to this. NEVI (23 CFR 680.116) requires >97% port
uptime, with exclusions allowed only with evidence. The UK requires 99% reliability on rapid
networks. Operators need a measurement they can defend, and the evidence to fix what it finds.

## 2. Goals and non-goals

### Goals
1. Measure **first-time charge success (FTCSR)** from real protocol traffic, next to NEVI uptime,
   with a public, versioned definition.
2. Work with **any CSMS**, without changing charger↔CSMS behaviour.
3. **Never take down charging.** Analytics is a side effect of the charging path, never a
   dependency of it.
4. **Never lose an acknowledged frame, and never count an attempt twice.** Prove both with tests,
   not adjectives.
5. Explain every decision with **evidence**: the charger events and raw frames behind it.
6. Later milestones. M2 ([design doc 0002](0002-m2-why-charging-fails.md)) answers three
   questions with evidence: did it fail (real open status data from UK and EU operators), who
   failed (the car, the charger, the power or the service), and who pays (no driver charged for a
   failed attempt; an audit, never billing). Then dispatch and MTTR (M3), and OCPP security
   profiles and impersonation detection (M4).

### Non-goals
- Being a CSMS: no billing, tariffs, smart charging or roaming.
- Charger firmware or hardware.
- An AI on the critical path. A summariser may come later, always with a rule-based fallback.

## 3. Overview

```
 Chargers ──OCPP-J──▶ gateway ──OCPP-J──▶ any CSMS
                         │ relay first, mirror second
                         ▼
                 local WAL (fsync = acknowledged) ──▶ Kafka ocpp.frames.v1
                                                        │
   pipeline: ocpp-ingestion (ACL) ─▶ charger-events.v1 ─┬─▶ charging-sessions ─▶ attempts.v1 / sessions.v1
                                                        └─▶ charger-health (NEVI uptime)
                         Postgres + TimescaleDB ──▶ query API ──▶ dashboard
```

The system is a modular monolith (ADR 0002) with four deployables: gateway, pipeline, API and
web. Each bounded context is a module with a pure domain core (ARCHITECTURE.md).

## 4. Detailed design

### 4.1 Gateway: in the path, fail-open (ADR 0001, ADR 0007)

The gateway terminates the charger's WebSocket, opens one to the CSMS with the same subprotocol,
and relays frames both ways unchanged.

**Order of work per frame: relay, then mirror.** The mirror call is synchronous and never blocks:
it appends to an in-memory group. A group commits every 5 ms (or at 1 MiB) with one `writev` and
one `fdatasync`. A record is **acknowledged** once its group is fsynced.

**Bounded buffering.** The WAL is capped at 1 GiB. When it is full, or the disk fails, the mirror
still consumes the sequence numbers, and the next record it can write is a
`MirrorGap {fromSeq, toSeq}`. Loss is always reported, never silent.

**Shipping.** A shipper reads acknowledged entries, sends them to Kafka (idempotent producer,
`acks=all`) and only then commits its position. Fully shipped segments are deleted.

**Why in the path rather than reading CSMS logs?** In the path is the only place that sees every
frame from every charger with no CSMS cooperation. The price is availability risk, which
fail-open design and a separate deployable address. An out-of-path ingestion mode stays possible:
ingestion consumes `ocpp.frames.v1` no matter who produces it.

### 4.2 Ingestion: the anti-corruption layer

`FrameStream`, one per charger, turns OCPP 1.6 and 2.0.1 frames into version-neutral
`charger-events.v1`, each with a gap-free per-charger `seq`. It owns everything protocol-shaped:

| Concern | Rule |
|---|---|
| Duplicates | Dropped on connection high-water mark and `(msgId, direction)` |
| Correlation | Every CALL is tracked, so a reply is matched to its call (invariant 7) |
| Time | One timeline per charger. Events are held, bounded (10 s or 32 events), until the charger clock is known, then everything is dated on it (invariant 6) |
| Time-outs | Measured on the charger clock from when the call was sent; results are inserted in event-time order |
| Gaps | 2.0.1 `seqNo` gaps and mirror gaps become events, exactly once |
| Privacy | Driver ID tokens are HMAC-hashed with a pepper before they leave ingestion |

No OCPP type leaves this context (dependency-cruiser rule `ocpp-protocol-stays-at-the-edge`).

### 4.3 Charging sessions: the core domain

`StationActivity`, one per station (ADR 0008), holds every connector's open attempt and session.

**Attempts open on the first sign of intent:** plug-in, authorization, remote start, or a
transaction with no attempt open.

**Binding.** A tap and a plug-in within 3 minutes are one attempt. A plug-in after a *rejected*
tap is absorbed: it's the same driver, already counted.

**Outcome.** Each attempt is decided exactly once by `SuccessPolicy v1`: ≥ 200 Wh and ≥ 2 min of
charging within 15 min. Failure reasons come from a closed list. `FirstAttemptPolicy v1` marks
retries: a failed attempt at the same station in the previous 10 minutes.

Both policies are versioned values, and each decision records the policy version. The full
definition, with worked examples and known biases, is the [FTCSR spec](../specs/metric-ftcsr.md).

### 4.4 Charger health

`StationHealth` holds port states (`Up`, `Down`, `Offline`, `Unknown`) and computes NEVI uptime per
port and UTC day. An EVSE 0 fault takes every port down. In v1, `T_excluded` is 0 and the result is
labelled "reported, not proven". Evidence-backed exclusions belong to compliance (M2). See the
[NEVI uptime spec](../specs/nevi-uptime.md).

### 4.5 Exactly-once effect (ADR 0006)

Kafka gives at-least-once delivery, and the effect must happen once:
1. **Sequence numbers** are assigned once, at the source of each stream.
2. **High-water marks** are saved in the same transaction as the aggregate. A replay at or below
   the mark is a no-op.
3. **A transactional outbox** carries integration events. One relay per schema leads (advisory
   lock), so per-key order survives replicas.
4. **Deterministic event IDs** let consumers that keep no marks deduplicate too.
5. **Optimistic concurrency** fences a consumer that lost its partition (ADR 0009).

### 4.6 Contracts

The topics are `ocpp.frames.v1`, `charger-events.v1`, `attempts.v1` and `sessions.v1`. They are
JSON Schema with an AsyncAPI 3 document, validated at every consumer and held to FULL_TRANSITIVE
compatibility in CI. A breaking change gets a new `.v2` topic.

### 4.7 Storage

There is one Postgres (TimescaleDB) and one schema per context:
- `ingestion.frames` is a daily-chunked hypertable;
- each aggregate is one JSON row with a version;
- read models are projected in the same transaction as the aggregate.

No context reads another's tables.

### 4.8 Query API and dashboard

The query API is Fastify with OpenAPI 3.1, read-only over projections. It serves fleet summary,
daily series, failure reasons, a charger list, per-charger attempts with evidence, and port
uptime.

The dashboard shows FTCSR as the hero figure, with uptime and FTCSR on one 0–100% axis. Every
chart has a table view and keyboard access.

## 5. Verification strategy

| Level | What it proves |
|---|---|
| Domain property tests (fast-check) | No double counting under duplication, reordering, reconnects and offline replays. FTCSR stays in [0, 1]. Session energy is monotonic. Output is deterministic. Ingestion output doesn't depend on the charger clock offset. |
| Use-case tests with in-memory fakes | Orchestration, outbox and dedupe behaviour |
| Integration tests (Testcontainers, real Postgres) | Stores, migrations, optimistic concurrency, outbox relay |
| Offline scenario run | The real bounded contexts wired in memory over a seeded fleet |
| **Live verification** (`make demo`, CI e2e) | 1. **Completeness:** every CALL the simulated chargers sent is stored, gap-free from seq 0. 2. **Equivalence:** the stored evidence, replayed in memory, equals the live API, attempt by attempt, evidence included. 3. Fidelity to the uncompressed simulation (informational). |

**Live verification found two real ingestion bugs**, both now fixed with tests:
- Events from before the clock skew was known were dated on the wall clock and expired every
  pending call.
- Replies to untracked calls were reported as anomalies.

### Results so far (seed 42, simulated data)

| Run | Reported uptime | FTCSR | Attempt success | Attempts |
|---|---|---|---|---|
| Offline baseline: 40 chargers, 14 days, 116,444 frames | 99.3% | 72.8% | 73.2% | 3,656 (= 3,656 driver intents) |
| Live smoke through the gateway: 6 chargers, 2 days | 97.23% | 68.92% | 69.74% | 76: replay and live identical, attempt by attempt |

The headline holds: uptime above 99% while roughly one in four first attempts fails. The live
smoke run differs from the uncompressed simulation (FTCSR 74.29%, 71 attempts) because it replays
two days in seconds: `Authorize` carries no timestamp (in OCPP 1.6 or 2.0.1), so it is dated on a receive clock
that didn't advance with simulated time. Equivalence (live = replay of what was stored) is the
correctness gate. Fidelity to the uncompressed simulation is reported but doesn't gate.
Capacity measurements are in [capacity.md](../capacity.md).

## 6. Service levels

See [slo.md](../slo.md). In short:
- gateway passthrough availability 99.95% a month;
- added p99 latency ≤ 20 ms per frame;
- pipeline freshness p95 ≤ 5 s;
- zero lost acknowledged frames;
- zero double-counted attempts.

## 7. Alternatives considered

| Decision | Chosen | Alternatives and why not |
|---|---|---|
| Where to observe traffic | In-path gateway (ADR 0001) | CSMS log ingestion: different for every CSMS, often incomplete. CSMS plugins: vendor lock-in. |
| Event backbone | Kafka, KRaft, keyed by charger (ADR 0003) | RabbitMQ: no replay. Redpanda: fine, but less familiar to most teams. Postgres-only queues: couples the gateway to the database. |
| Unit of consistency | Per-station aggregate (ADR 0008) | Per attempt: station-wide faults and retries span attempts. Per connector: the same problem. |
| Aggregate storage | JSON row with version (ADR 0009) | Event sourcing: replay cost and schema evolution for little gain, when the input stream is already replayable. |
| Runtime | Node 26, no build step (ADRs 0004, 0005) | Go for the gateway: revisit only if load tests miss the latency SLO. A build step: slower feedback, and source maps in production. |
| Metric definition | Attempt-based FTCSR with versioned policies | Transaction success: blind to failures before a transaction. Session-only: the same blind spot. |

## 8. Cross-cutting concerns

**Security (M4 builds most of this).** The planned measures are:
- OCPP Security Profiles 2 and 3 at the gateway;
- per-charger certificates;
- impersonation detection (two live connections for one identity, certificate or IP mismatch);
- rate limits.

Today the gateway validates charger IDs and refuses malformed upgrades. Images run as non-root
with read-only code, use pinned digests, and have build scripts disabled (ADR 0010). CI runs
gitleaks, OSV and SBOM jobs. A STRIDE threat model comes before M4.

**Privacy.** Driver tokens are HMAC-hashed in charger events. *Known gap:* `ingestion.frames`
keeps raw frames, including raw ID tokens, as evidence, and has no retention policy yet. Before any
real deployment, add a TimescaleDB retention policy, restrict access to the evidence table, and
consider redacting tokens at the gateway mirror.

**Observability.** Structured JSON logs (pino). Prometheus metrics on every service:
- gateway: connections, frames, bytes, per-frame handler time, WAL backlog and refusals,
  event-loop delay;
- pipeline: consumer lag, batch time, data-quality notes, contract rejections.

OpenTelemetry traces through Kafka headers are planned with the `obs` profile.

**Operations.** Graceful shutdown drains WebSocket connections. Every alert has a runbook
([runbooks/](../runbooks/README.md)).

## 9. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| The gateway becomes a single point of failure for charging | Medium | High | Fail-open relay, separate deployable, horizontal scale behind an L4 load balancer; chargers reconnect on their own |
| The success thresholds are contested | High | Medium | Versioned public spec; the policy version is stored with every decision; reprocessing is possible from stored frames |
| Charger clocks and missing timestamps distort timing | High | Medium | One timeline per charger (invariant 6); compression artefacts reported, not hidden |
| Kafka client native binary support lags Node | Medium | Medium | sha256-pinned binary fetched at build time; Node 24 fallback (ADR 0004) |
| Raw evidence holds personal data | Medium | High | Retention, access control and redaction before real data (§8) |

## 10. Rollout and milestones

| Milestone | Scope | Status |
|---|---|---|
| M0 Foundations | Repo, fitness functions, CI, compose, ADRs | Done |
| M1 Truth | Gateway, ingestion, attempts and sessions, uptime, dashboard, seeded demo | Done: live run verified |
| M2 Why charging fails | Did it fail (real open status data, UK regulation 7 and EU AFIR), who failed (car, charger, power or service, with evidence), who pays (payment assurance); region rule packs; a real charger stack and CSMS in CI; hosted read-only demo ([design doc 0002](0002-m2-why-charging-fails.md)) | In progress |
| M3 Fix | Temporal dispatch, MTTR, repeat visits, SLA timers | Planned |
| M4 Trust | Security profiles, certificates, impersonation detection; closes the open items in the [threat model](../threat-model.md) | Planned |
| M5 Proof | Load and chaos at 10k chargers, cost model | Planned |

A real deployment would start in **shadow mode**: the gateway in front of a small set of chargers,
with metrics compared against the CSMS's own reports, before the fleet routes through it.

## 11. Open questions

1. Should the first-attempt rule use the hashed token, when present, to tell different drivers
   apart? (A v2 policy.)
2. What latency does the gateway add at 10k connections on production hardware? (M5. Laptop
   figures are in capacity.md.)
3. CitrineOS behind the gateway as the e2e CSMS: pin a version and confirm its licence before
   vendoring.
4. OCPI open-data export: which OCPI version do UK operators expect for the 2023 regulations?
