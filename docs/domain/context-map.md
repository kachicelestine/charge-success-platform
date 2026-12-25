# Context map

How the bounded contexts relate (DDD strategic design). CI fails if a published topic or an
implemented module is missing from this page (`scripts/fitness/check-context-map.mjs`). Planned
contexts are marked with their milestone; the M2 plan is [design doc 0002](../design/0002-m2-why-charging-fails.md).

```
 External Published Languages: OCPP-J 1.6 / 2.0.1 / 2.1 (the gateway mirrors every frame: ocpp.frames.v1)
                               UK OCPI 2.2.1 and EU DATEX II open status data · payment provider events (simulated today)

 ocpp-ingestion [ACL] ──charger-events.v1──▶ charging-sessions (core) ──attempts.v1, sessions.v1──┐
                      └─charger-events.v1──▶ charger-health (core) ◀── status-observations.v1 ─┐  │
 open-data-ingestion [ACL] ────────────────────────────────────────────────────────────────────┘  │
 charger-health ── signals.v1 ──────▶ diagnostics (core) ◀── charger-events.v1, attempts.v1 ─────┤
 payment feed [ACL] ─ payment-events.v1 ─▶ payment-assurance (core) ◀── attempts.v1, sessions.v1 ─┘
 diagnostics ── failures.v1 ──▶ compliance, dashboards   payment-assurance ── payment-findings.v1 ──▶ dashboards
 failures · status time · outage segments · data quality ──(Conformist)──▶ compliance: UK, AFIR, NEVI packs, open-data report ── OHS + PL ──▶ reports
 Later: recovery (M3, dispatch; consumes failures.v1) · charger-identity (M4, OCPP security profiles)
 Shared Kernel: packages/shared-kernel        Any CSMS: transparent behind the gateway (no model shared)
```

## Relationships

| Upstream → downstream | Pattern | Contract | Status |
|---|---|---|---|
| OCPP (Open Charge Alliance) → gateway | Published Language, transparent proxy | OCPP-J 1.6 / 2.0.1 / 2.1 | implemented |
| gateway → ocpp-ingestion | Published Language | `ocpp.frames.v1` | implemented |
| ocpp-ingestion → every other context | **Anti-corruption layer** + Open Host Service | `charger-events.v1` | implemented |
| ocpp-ingestion → charging-sessions | Customer/Supplier | `charger-events.v1` | implemented |
| ocpp-ingestion → charger-health | Customer/Supplier | `charger-events.v1` | implemented |
| charging-sessions → diagnostics | Customer/Supplier | `attempts.v1` | implemented: diagnostics opens a failure case per `AttemptFailed`; one consumer group reads its three input topics, co-partitioned (ADR 0020, ADR 0022) |
| ocpp-ingestion → diagnostics | Customer/Supplier | `charger-events.v1` | implemented: the evidence each failure case is decided from |
| charging-sessions → payment-assurance | Customer/Supplier | `attempts.v1`, `sessions.v1` | implemented in the module: a hold is matched to the attempt it paid for, and settled against its session end and final energy; one consumer group, `csp-payment-assurance`, reads the three input topics, co-partitioned, in the pipeline (ADR 0015) |
| charging-sessions → compliance, dashboards | Customer/Supplier | `attempts.v1`, `sessions.v1` | published; consumers planned (M2) |
| UK OCPI feeds → open-data-ingestion | **Anti-corruption layer** | OCPI 2.2.1 Locations | implemented: the collector polls, archives and logs status facts (ADR 0014) |
| EU DATEX II access point → open-data-ingestion | **Anti-corruption layer** | DATEX II 3.7, AFIR profile (JSON) | implemented: the collector polls one national access point's statuses and, hourly, its table (ADR 0017) |
| open-data-ingestion → charger-health | Customer/Supplier | `status-observations.v1` | implemented: relayed from the collector's poll log (ADR 0016); charger-health keeps status time per EVSE (`docs/specs/status-time.md`) |
| payment feed → payment-assurance | **Anti-corruption layer** in front of each source, publishing our own Published Language | `payment-events.v1` (`docs/specs/payment-assurance.md` §3) | contract and consumer implemented; the simulated provider (`scenarios/src/payments.ts`) is the first source, offline and, through the demo seed, live. Provider webhooks, OCPP 2.1 `NotifySettlement` and OCPI CDRs are later adapters behind the same contract (ADR 0015) |
| payment-assurance → dashboards; later recovery | Customer/Supplier | `payment-findings.v1` | published (`docs/specs/payment-assurance.md` §8); consumers planned (M2) |
| diagnostics → compliance, dashboards; later recovery | Customer/Supplier | `failures.v1` | published (`docs/specs/fault-attribution.md`); consumers planned (M2; recovery M3) |
| charger-health → diagnostics | Customer/Supplier | `signals.v1` | implemented: one supply verdict per transaction end (`docs/specs/power-signals.md`, ADR 0021); attribution/v2 waits for the verdict on a failed attempt's transaction and reads it (ADR 0022) |
| charger-health → compliance | Customer/Supplier | `uptime.v1` | planned (M2) |
| charger-health → compliance | Conformist | status time, through `statusTimeQueries` (public API, in process) | implemented: `uk-pcpr-2023-reg7@v1` and `eu-afir-art20-data@v1` (`docs/specs/uk-reliability.md`, `docs/specs/eu-afir-data.md`) |
| charger-health → compliance | Conformist | port time and outage segments, through `healthQueries.portTimeAndOutages`, one snapshot (public API, in process) | implemented: `us-nevi-680.116@v1` (`docs/specs/nevi-uptime.md`, ADR 0023) |
| diagnostics → compliance | Conformist | failure cases, through `diagnosisQueries.failures` (public API, in process) | implemented: the evidence behind each NEVI exclusion (ADR 0023) |
| open-data-ingestion → compliance | Conformist | data quality and what each poll did, through `summariseDataQuality` (public API, in process; wired by `apps/open-data-report`) | implemented: `unobserved-cause@v1` and the anonymised open-data report (`docs/specs/open-data-quality.md`) |
| other upstream contexts → compliance | Conformist | the topics above, as they are | planned (M2) |
| recovery → field-service tools | Anti-corruption layer | their APIs | later (M3) |
| gateway → any CSMS | Transparent proxy; nothing of the CSMS model enters ours | OCPP-J | implemented |

## Topics

| Topic | Key | Producer | Consumers | Schema |
|---|---|---|---|---|
| `ocpp.frames.v1` | chargerId | gateway (WAL shipper) | ocpp-ingestion | `packages/event-contracts/src/schemas/ocpp-frames.v1.ts` |
| `charger-events.v1` | chargerId | ocpp-ingestion (outbox) | charging-sessions, charger-health, diagnostics | `charger-events.v1.ts` |
| `attempts.v1` | chargerId | charging-sessions (outbox) | dashboards, diagnostics, payment-assurance; compliance (planned) | `attempts.v1.ts` |
| `sessions.v1` | chargerId | charging-sessions (outbox) | payment-assurance; compliance (planned) | `sessions.v1.ts` |
| `status-observations.v1` | feedId | open-data-ingestion (relay from the poll log, ADR 0016) | charger-health (compliance reads its status time, not the topic) | `status-observations.v1.ts` |
| `failures.v1` | chargerId | diagnostics (outbox) | compliance, dashboards (planned); recovery (M3) | `failures.v1.ts` |
| `signals.v1` | chargerId | charger-health (outbox) | charger-health's read model; diagnostics; recovery (M3) | `signals.v1.ts` |
| `payment-events.v1` | chargerId | a payment feed adapter (the simulated provider) | payment-assurance | `payment-events.v1.ts` |
| `payment-findings.v1` | chargerId | payment-assurance (outbox) | dashboards (planned) | `payment-findings.v1.ts` |

All nine are FULL_TRANSITIVE compatible with `packages/event-contracts/baseline/` (`pnpm contracts:check`).
A breaking change means a new `.v2` topic, never an edit.

## In-process dependencies

Modules never import each other's code. The only shared code is `packages/shared-kernel` (IDs,
`Result`, time and units) and protocol or contract libraries: `packages/ocpp-protocol` is allowed in
ocpp-ingestion and charger-identity only; `packages/event-contracts` in any context. Composition
roots in `apps/*` wire modules together through their public `src/index.ts`. dependency-cruiser
enforces all of this (`.dependency-cruiser.cjs`).
