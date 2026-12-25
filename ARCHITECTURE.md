# Architecture

How the code is organised, why, and which rules CI enforces. Read this before changing a
boundary. The detail lives elsewhere and is linked:
- relationships between contexts: [docs/domain/context-map.md](docs/domain/context-map.md);
- vocabulary: [docs/domain/glossary.md](docs/domain/glossary.md);
- decisions: [docs/adr/](docs/adr/README.md);
- the reasoning end to end: [the design doc](docs/design/0001-charge-success-platform.md).

## 1. The system in one picture

```
            OCPP-J 1.6 / 2.0.1                 OCPP-J (unchanged)
 Chargers ──────────────────▶ apps/gateway ──────────────────────▶ any CSMS (stub-csms in dev)
                                  │ relays first, then mirrors (fail-open)
                                  ▼
                     WAL on local disk (fsynced = acknowledged, bounded)
                                  │ shipper (idempotent producer, acks=all)
                                  ▼
                       Kafka: ocpp.frames.v1 (key = chargerId)
                                  │
 apps/pipeline ───────────────────┼───────────────────────────────────────────────┐
   ocpp-ingestion  (ACL) ── outbox ──▶ charger-events.v1 ──┬──▶ charging-sessions ── outbox ──▶ attempts.v1, sessions.v1
                                                           ├──▶ charger-health      (port uptime; power ── outbox ──▶ signals.v1)
            charger-events.v1 + attempts.v1 + signals.v1 ─┴──▶ diagnostics       ── outbox ──▶ failures.v1
  payment-events.v1 + attempts.v1 + sessions.v1 ─────────────▶ payment-assurance ── outbox ──▶ payment-findings.v1
                                  │
                       Postgres + TimescaleDB (one schema per context)
                                  │
                 apps/api (Fastify, OpenAPI 3.1, read-only) ──▶ apps/web (Next.js dashboard)
```

Every arrow after the gateway is asynchronous and replayable. Charging never waits for analytics:
the gateway forwards a frame before mirroring it, and if Kafka is down the WAL absorbs the frames
until it fills. From then on mirroring is reported as a `MirrorGap`, never lost silently (ADR 0007).

## 2. Layers and the dependency rule

```
 apps/*                composition roots: config → adapters → use cases. No business logic.
 adapters/inbound      Kafka batch handlers that call use cases
 adapters/outbound     Postgres stores, outbox publisher, contract mappers (implement ports)
 application           use cases (commands, queries) and the ports they need
 domain                aggregates, value objects, policies, domain events. Pure.
 packages/shared-kernel  branded IDs, Result, time and units. No business rules.
```

Source dependencies point inward only:
- **Domain** code imports only itself and the shared kernel. It has no Node built-ins, no I/O and
  no `Date.now()`; time arrives as data.
- **Application** code declares ports and imports no adapters, apps, frameworks or I/O modules.
- **Adapters** translate both ways. OCPP payloads, rows and Kafka messages never cross inward.
- **Expected failures** are typed `Result`s. Exceptions mean bugs.

## 3. Modules (bounded contexts)

| Module | Type | Status | Aggregate | In → out |
|---|---|---|---|---|
| [ocpp-ingestion](modules/ocpp-ingestion/README.md) | Anti-corruption layer | M1 ✔; M2: vehicle IDs pseudonymised ✔ (ADR 0013) | `FrameStream` (per charger) | `ocpp.frames.v1` → `charger-events.v1`; a car's own ID (Autocharge) is pseudonymised before a frame is stored or read, and only its signature is published |
| [charging-sessions](modules/charging-sessions/README.md) | **Core** | M1 ✔ | `StationActivity` (attempts and sessions per station, ADR 0008) | `charger-events.v1` → `attempts.v1`, `sessions.v1` |
| [charger-health](modules/charger-health/README.md) | **Core** | M1 ✔ (uptime); M2: status time ✔, power signals ✔, outage segments ✔ (ADR 0023), status truth | `StationHealth` (ports per station), `FeedTimeline` (per open-data feed), `StationPower` (supply per station, ADR 0021) | `charger-events.v1` → uptime projection and outage segments; `status-observations.v1` → status time ([spec](docs/specs/status-time.md)); `charger-events.v1` → `signals.v1`: a supply verdict per session ([spec](docs/specs/power-signals.md)) |
| [diagnostics](modules/diagnostics/README.md) | **Core** | M2: attribution ✔ (live in the pipeline and offline), reading power signals ✔ (`attribution/v2`, ADR 0022) | `StationDiagnosis` (failure cases per station, ADR 0020) | `charger-events.v1`, `attempts.v1`, `signals.v1` → `failures.v1`: who failed, by versioned rules (ADR 0012, [spec](docs/specs/fault-attribution.md)); a failed attempt whose transaction ended waits for that session's supply verdict (ADR 0022) |
| [compliance](modules/compliance/README.md) | Supporting | M2: UK regulation 7 ✔, EU AFIR data ✔, open-data report ✔, US NEVI ✔ (ADR 0023) | none: pure rule packs. NEVI decides nothing over time, so the planned `OutageRecord` isn't needed (ADR 0023) | status time → UK reliability, by the regulation and by the guidance ([spec](docs/specs/uk-reliability.md)), and AFIR dynamic-data completeness ([spec](docs/specs/eu-afir-data.md)); poll history → whose doing unobserved time was, in an anonymised report ([spec](docs/specs/open-data-quality.md)); port time, outage segments and failure cases → NEVI uptime with evidenced exclusions, computed when asked for ([spec](docs/specs/nevi-uptime.md)) |
| [open-data-ingestion](modules/open-data-ingestion/README.md) | Anti-corruption layer | M2: UK collection ✔, `status-observations.v1` ✔, EU DATEX II ✔ | `FeedSnapshot` (per feed) | UK OCPI 2.2.1 and EU DATEX II 3.7 (AFIR, ADR 0017) open status data → raw archive and poll log (ADR 0014) → `status-observations.v1`, relayed from the log (ADR 0016) |
| [payment-assurance](modules/payment-assurance/README.md) | **Core** | M2: the domain, stores and contracts ✔ (ADR 0015); live in the pipeline and offline ✔, graded against a simulated card-payment provider ✔; published live by the demo seed, served by the API and shown on the dashboard ✔ | `StationPayments` (holds, attempts and sessions per station, ADR 0015) | `payment-events.v1`, `attempts.v1`, `sessions.v1` → `payment-findings.v1`: who pays. Each card hold matched to the attempt it paid for and checked once it should have been settled: charged for a failed attempt, held twice, captured beyond the hold, or still held. It recommends refunds and releases; it never moves money ([spec](docs/specs/payment-assurance.md)) |
| recovery | Supporting | Later (M3) | `WorkOrder` (Temporal process manager) | failures, signals → `work-orders.v1` |
| charger-identity | Supporting | Later (M4) | `ChargerCredential` | connection metadata → `security-events.v1` |

Planned modules are listed here and on the [context map](docs/domain/context-map.md); their folders
arrive with their first code ([design doc 0002](docs/design/0002-m2-why-charging-fails.md) plans M2).
The fitness scripts treat a module folder without a `package.json` as planned.

Every implemented module has the same shape:

```
modules/<name>/
├─ package.json      "exports": { ".": "./src/index.ts" }   ← the only door in
├─ README.md         Purpose · Ubiquitous language · Events · Ports · Invariants
├─ src/domain/       pure model
├─ src/application/  commands/, queries/, ports/
├─ src/adapters/     inbound/ (Kafka handlers), outbound/ (postgres/, outbox mapping)
└─ test/             domain/ (property + examples) · application/ (in-memory fakes) · adapters/ (*.int.test.ts, Testcontainers)
```

## 4. Deployables

A modular monolith (ADR 0002). Modules are the unit of design; deployables are the unit of
operation.

| App | Hosts | Why it's separate |
|---|---|---|
| `apps/gateway` | the WebSocket proxy, WAL and shipper | It's in the charging path: the strictest availability, and it scales with connections |
| `apps/pipeline` | ingestion, charging-sessions, charger-health, diagnostics and payment-assurance consumers (charger events, attempts, open-data status time, power signals from charger events, diagnostics reading those signals, and payment facts with the attempts and sessions they paid for); outbox relays; the tick for quiet stations' payment holds; migrations | One process, scaled by Kafka partitions |
| `apps/api` | the public query use cases of charging-sessions (attempts, FTCSR), charger-health (uptime, port state), diagnostics (who failed), payment-assurance (who pays) and compliance (the NEVI report) | Stateless reads, scaled independently |
| `apps/web` | the dashboard | UI release cadence |
| `apps/stub-csms` | an accept-all CSMS | A test double only; never in production |
| `apps/open-data-collector` | open-data-ingestion's poller, raw archive, poll log and relay | Its own schedule and internet egress; it must keep collecting while the core stack is down (ADR 0014), so it publishes from its log afterwards (ADR 0016) |
| `apps/open-data-report` | a job: replays the collector's log through status time, data quality and the rule packs, and writes the anonymised report | Run by hand over a finished window; it only reads the log, and it alone holds the label key |

`src/main.ts` in each app is the composition root: typed config, adapters built by hand, and plain
constructor injection. No DI container.

## 5. Correctness: where each guarantee lives

| Guarantee | Mechanism | Proof |
|---|---|---|
| No acknowledged frame is lost | Group-commit WAL; fsync before acknowledging; ship to Kafka before deleting (ADR 0007) | WAL and mirror tests (torn tail truncated, only fsynced entries readable, one `MirrorGap` per refusal outage); live-run completeness check |
| Exactly-once effect end to end | Gap-free `seq` per stream; high-water mark saved with the state; transactional outbox; deterministic event IDs (ADR 0006) | Property tests: one attempt per driver intent under replay chaos; replaying the same input gives identical output |
| One timeline per charger | Ingestion holds events until the charger clock is known, then dates everything on it (FrameStream invariant 6) | Property test: output doesn't depend on the charger-to-receive clock offset (±10 years) |
| No attempt counted twice | One open attempt per connector, decided once, inside `StationActivity` | Property tests over generated traces (duplicates, reorders, reconnects, offline replays) |
| Each attempt matches what the driver did | The simulator records a run manifest; the verifier pairs the pipeline's attempts with it by charger, EVSE and time ([spec](docs/specs/ground-truth.md)) | `make accuracy`: every expected attempt matched on baseline, mixed-faults and power-limited; 16 mutations killed |
| Each failure answered once, by a recorded rule | One case per failed attempt inside `StationDiagnosis`; the policy version is recorded; reclassification appends a revision (ADR 0020) | Property tests: answers don't depend on how the three topics interleave, late facts and late supply verdicts included; one case per attempt, revisions without gaps. `make accuracy`: every failed attempt answered as the hidden labels require, and every answer inferred across sessions right. Stryker on the diagnostics domain: 93.76%, and CI fails below 80% |
| One supply verdict per session, from power offered | `StationPower` gives every transaction end exactly one summary; the reference only grows; a verdict reads only the station's past (ADR 0021) | Property tests: one summary per end, redelivery and batching change nothing. `make accuracy SCENARIO=power-limited`: drained-battery verdicts only where the simulator put batteries |
| An outage excluded only with evidence | `us-nevi-680.116@v1` excludes a segment only when every failure case about it is `direct` and in one excludable domain, and the segment is the whole outage: it came from no other outage state and went straight back to `Up`; it names the cases (ADR 0023) | Property tests: excluded time never exceeds outage time, exclusions never overlap, every segment is excluded or counted with a reason. `make accuracy`: no exclusion of an outage that didn't begin during a fault of its category's side (519 of 519 right on mixed-faults) |
| Works with charger software and a CSMS we didn't write | The gateway and pipeline unchanged, with EVerest behind and CitrineOS in front, over the OCPP 2.1 they negotiate (ADR 0024) | The real-charger CI job: five scenarios played through EVerest get the answers fixed before measuring, and the stored evidence replayed in memory gives the same attempts and answers. A recorded run is replayed by a unit test (`scenarios/test/real-charger-trace.test.ts`) |
| Every hold that broke a payment rule is found, once | One finding at most per hold inside `StationPayments`, by versioned rules (`payment-assurance/v1`); a hold's totals are a function of its set of facts; a hold is checked only once it should have been settled, by event time (ADR 0015) | Property tests: the books balance (authorised + overrun = captured + released + open) for any facts; answers don't depend on the order, duplication or batching of the three topics; every injected payment fault found and no clean hold flagged. One store contract suite against the in-memory store and real Postgres. Stryker on the domain, and CI fails below 80%. End to end on every scenario (`make accuracy`): every fault a simulated card-payment provider injects is found with the right kind, money and attempt, no hold it settled right is flagged, and the answers are the same whichever topic arrives last (`scenarios/test/payments.test.ts`) |
| No stored or published data holds a car's address | The ingest use case pseudonymises every vehicle ID before the aggregate reads a frame or the store writes it, keeping the vendor prefix (if universal) and a keyed digest; pseudonymising twice changes nothing (ADR 0013, [spec](docs/specs/vehicle-identification.md)) | Tests: no address in stored evidence or published events, for any octets and separators (property); a replay of the stored evidence publishes exactly what live did |
| Concurrent writers can't corrupt state | One JSON row per aggregate, optimistic `version` (ADR 0009) | Integration tests against real Postgres |
| Live equals replay | `verify`: stored evidence replayed in memory must equal the live API, attempt by attempt, and each failure's answer as the API serves it (a different revision or evidence is reported, not gated); the API's attribution report when the stack holds only that run's chargers; the live power summaries, session by session; the NEVI report, under the same condition as the attribution report; and, with the webhooks the seed published, each charger's payment findings, and the payment summary under the same condition and when no other station has a payment finding in the range (a station with card holds but no attempt is not on the charger list) | The stack's `seed` service on every load (CI e2e job) |

## 6. Enforcement (architecture fitness functions)

`pnpm arch` runs in CI and fails the build on any violation.

| Rule (`.dependency-cruiser.cjs`) | What it stops |
|---|---|
| `domain-is-pure` | Domain importing anything except domain code and the shared kernel |
| `application-has-no-adapters-or-frameworks` · `application-does-no-io` | Use cases reaching for adapters, apps, frameworks or I/O modules |
| `public-api-only-across-modules` · `public-api-only-from-outside` | Deep imports into another module |
| `packages-sit-below-modules` · `shared-kernel-depends-on-nothing` | Shared code depending upward |
| `ocpp-protocol-stays-at-the-edge` | Any module but ocpp-ingestion and charger-identity importing the OCPP protocol library (apps at the edge may) |
| `apps-do-not-import-apps` | Composition roots coupling to each other |
| `production-code-uses-no-dev-dependencies` · `no-undeclared-dependencies` · `no-unresolvable` | Phantom or test-only dependencies in shipped code |
| `no-cycles` | Any circular dependency |
| `no-peeking-at-ground-truth` | Anything but the scenario verifiers (accuracy, live verify) and the real-charger driver importing the fault labels, so attribution is graded against labels it can't see (design doc 0002 §4.4, ADR 0024) |

Two more checks run alongside:
- `scripts/fitness/check-modules.mjs`: every implemented module exposes exactly `./src/index.ts`,
  and its README has Purpose, Events and Ports sections.
- `scripts/fitness/check-context-map.mjs`: the context map names every published topic and every
  implemented module.

`pnpm contracts:check` holds every topic schema to FULL_TRANSITIVE compatibility with its baseline.
A breaking change is a new `.v2` topic.

## 7. Where to find a rule

| Question | File |
|---|---|
| What counts as a successful attempt? | `modules/charging-sessions/src/domain/policies.ts` (SuccessPolicy v1, FirstAttemptPolicy v1) and [docs/specs/metric-ftcsr.md](docs/specs/metric-ftcsr.md) |
| How is an attempt opened, bound and decided? | `modules/charging-sessions/src/domain/station-activity.ts`, `attempt.ts` |
| How is uptime computed? | `modules/charger-health/src/domain/uptime.ts` and [docs/specs/nevi-uptime.md](docs/specs/nevi-uptime.md) |
| Who failed: the car, the charger or the power? | `modules/diagnostics/src/domain/attribution-policy.ts` (`attribution/v2`) and [docs/specs/fault-attribution.md](docs/specs/fault-attribution.md) |
| Was a driver charged right for what they got? | `modules/payment-assurance/src/domain/findings.ts` (`payment-assurance/v1`), `matching.ts`, `hold.ts` and [docs/specs/payment-assurance.md](docs/specs/payment-assurance.md) |
| Which outages may NEVI exclude? | `modules/compliance/src/domain/nevi-uptime.ts` (`us-nevi-680.116@v1`), [docs/specs/nevi-uptime.md](docs/specs/nevi-uptime.md) §4 and ADR 0023 |
| Could the site give a session power? | `modules/charger-health/src/domain/station-power.ts` (`power/v1`) and [docs/specs/power-signals.md](docs/specs/power-signals.md) |
| How is UK regulation 7 reliability computed? | `modules/compliance/src/domain/uk-reliability.ts` and [docs/specs/uk-reliability.md](docs/specs/uk-reliability.md) |
| Whose doing was a feed's unobserved time? | `modules/compliance/src/domain/unobserved-cause.ts` and [docs/specs/open-data-quality.md](docs/specs/open-data-quality.md) |
| Who really failed in a simulated fault? | `scenarios/src/ground-truth/labels.ts` and [docs/specs/ground-truth.md](docs/specs/ground-truth.md); only the verifier may import it |
| What does the real charger stack inject, and what answer must each fault get? | `scenarios/src/real-charger/plan.ts` (what the driver tells EVerest), `scenarios/src/ground-truth/real-charger.ts` (the expected answers) and ADR 0024 |
| How do OCPP 1.6 and 2.0.1 map to charger events? | `modules/ocpp-ingestion/src/domain/translate-v16.ts`, `translate-v201.ts` |
| What happens to a car's own ID (Autocharge)? | `modules/ocpp-ingestion/src/domain/vehicle-id.ts`, [docs/specs/vehicle-identification.md](docs/specs/vehicle-identification.md) and ADR 0013 |
| Dedupe, clock skew, time-outs, gaps? | `modules/ocpp-ingestion/src/domain/frame-stream.ts` (invariants listed in the file header) |
| What is "acknowledged" at the gateway? | `apps/gateway/src/wal/wal.ts` and ADR 0007 |
| What does each topic look like? | `packages/event-contracts/src/schemas/*.ts` |
