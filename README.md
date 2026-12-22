# Charge Success Platform

**Your chargers report 99% uptime. Your drivers see 7x%. This measures what drivers see, and
explains why.**

An OCPP gateway and event pipeline that sits between EV chargers and any charging station
management system (CSMS). It mirrors every protocol frame without changing charging behaviour,
rebuilds driver *attempts* (not just transactions), and reports first-time charge success (FTCSR)
next to NEVI uptime, with the evidence behind every number.

> All data in this repository is **simulated** and labelled as such. No operator, OEM or customer
> data is used, and no relationship with any of them is implied.

## Results (seed 42, simulated fleet)

| | Reported uptime (NEVI) | FTCSR | Attempts |
|---|---|---|---|
| 40 chargers, 14 days, 116,444 frames (faithful simulation) | **99.3%** | **72.8%** | 3,656 = 3,656 driver intents |

The gap is the product: chargers that report "up" while about one first attempt in four fails.

**Verified live, end to end.** The same fleet played through the real stack (gateway → WAL → Kafka →
pipeline → Postgres → API):
- **Complete:** 58,267 charger calls sent; 116,484 records stored, gap-free, none lost.
- **Equivalent:** replaying the stored evidence through the domain gives exactly what the live API
  serves, all 4,054 attempts identical field by field.

Why the live attempt count differs from the simulation, and why that's expected, is in
[the metric spec §9](docs/specs/metric-ftcsr.md). Capacity and latency on a 4-thread laptop:
[docs/capacity.md](docs/capacity.md).

## Quickstart

Docker is the only requirement: Docker Desktop, or Docker Engine with Compose 2.30 or later, with
4 GB or more of memory and host ports 10000–10999 free. No Node, pnpm or Make on your machine.

```bash
git clone https://github.com/kachicelestine/charge-success-platform.git
cd charge-success-platform
docker compose up -d --wait   # build and start the stack, then load and verify a simulated demo fleet
```

When the command returns, the data is loaded and checked: open the dashboard at
http://localhost:10030 and the API docs at http://localhost:10010/docs. The first run builds the
images and takes a few minutes; later runs start in seconds and keep the data. Stop with
`docker compose down`.

To develop: `make bootstrap` installs the pinned Node 26 and pnpm, `make verify` runs the quality
gate, and `make demo SCENARIO=baseline SEED=42` reloads the stack from empty with that scenario.
No Docker? `make demo-offline SCENARIO=baseline` runs the same bounded contexts in memory.
Windows notes, ports and every tool: [docs/dev-setup.md](docs/dev-setup.md).

## How it works

```
 Chargers ──OCPP-J──▶ gateway ──OCPP-J──▶ any CSMS       relay first, mirror second: analytics never blocks charging
                         │
                 local WAL (fsync = acknowledged, bounded; losses reported as MirrorGap)
                         ▼
                 Kafka ocpp.frames.v1 ──▶ ocpp-ingestion (anti-corruption layer) ──▶ charger-events.v1
                                              ├──▶ charging-sessions: attempts, sessions, FTCSR ──▶ attempts.v1, sessions.v1
                                              └──▶ charger-health: NEVI port uptime
                         Postgres + TimescaleDB ──▶ query API (OpenAPI 3.1) ──▶ dashboard
```

- **Attempts, not transactions.** A rejected card or an unanswered authorization never creates an
  OCPP transaction, yet it's exactly what drivers complain about. An attempt opens on the first
  sign of intent and is decided once by a versioned success policy (≥ 200 Wh and ≥ 2 min of charging
  within 15 min).
- **Exactly-once effect** on at-least-once delivery: sequence numbers at each source, high-water
  marks saved with the state, a transactional outbox (ADR 0006).
- **One timeline per charger.** Charger clocks drift, reset, and omit timestamps. Ingestion dates
  everything on the charger clock, and a property test proves the output doesn't change when the
  charger-to-gateway clock offset moves by ±10 years.
- **Domain-Driven Design and Clean Architecture, enforced.** Bounded contexts are modules with a
  pure domain core. dependency-cruiser fails CI on any boundary violation
  ([ARCHITECTURE.md](ARCHITECTURE.md)).

## What's proven, and how

| Claim | Evidence |
|---|---|
| No attempt counted twice | Property tests over generated traces with duplicates, reordering, reconnects and offline replays; live equivalence |
| No acknowledged frame lost | WAL tests (torn tails, fsync-only reads); one `MirrorGap` per refusal; live completeness |
| Live equals domain | Every `docker compose up` that loads data runs `verify` (also the CI e2e job) |
| Boundaries hold | `pnpm arch`: 13 dependency-cruiser rules, module README checks, context-map check |
| Contracts don't break | `pnpm contracts:check`: four topics, FULL_TRANSITIVE compatibility |

`make verify` runs lint, architecture rules, contract checks, typecheck and 130+ unit and property
tests. `make test-int` runs the integration tests against real Postgres (Testcontainers).

**Bugs the verification caught,** each fixed with a regression test:
- events dated before a charger's clock was known expired every pending call;
- replies to untracked calls were reported as anomalies;
- a 13 ms backwards step of the gateway's wall clock made the evidence replay invent a gap.

## Status

| Milestone | Scope | |
|---|---|---|
| M0 Foundations | Repo, fitness functions, CI, Compose, ADRs | ✔ |
| M1 Truth | Gateway, ingestion, attempts and sessions, uptime, dashboard, seeded live demo | ✔ |
| M2 Why | Failure diagnosis to ChargeX MREC codes, status truth, power quality, NEVI and UK reports | next |
| M3 Fix | Temporal dispatch and escalation, MTTR, repeat visits | planned |
| M4 Trust | OCPP security profiles, certificates, impersonation detection, threat model | planned |
| M5 Proof | 10k-charger load and chaos tests, cost model, hosted demo | planned |

## Documentation

| | |
|---|---|
| [Design doc](docs/design/0001-charge-success-platform.md) | Problem, goals, design, alternatives, risks, rollout |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Layers, modules, deployables, enforced rules, where each rule lives |
| [ADRs](docs/adr/README.md) | 11 decisions, from the in-path gateway to the supply chain |
| [FTCSR spec](docs/specs/metric-ftcsr.md) · [NEVI uptime spec](docs/specs/nevi-uptime.md) | Versioned metric definitions, worked examples, known biases |
| [Domain](docs/domain/) | [Event Storming](docs/domain/event-storming.md), [context map](docs/domain/context-map.md), [glossary](docs/domain/glossary.md), [aggregate canvases](docs/domain/aggregates/README.md) |
| [SLOs](docs/slo.md) · [capacity](docs/capacity.md) · [runbooks](docs/runbooks/README.md) | Operability |

Built by [Kachi Celestine](https://www.kachicelestine.com).
