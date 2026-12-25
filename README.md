# Charge Success Platform

**EV chargers report about 99% uptime, yet drivers still leave without a charge. This platform
measures what drivers actually experience, attempt by attempt, and keeps the evidence behind
every number.**

- In J.D. Power's 2026 US public charging study, **12% of charging visits ended without a
  charge** ([J.D. Power, Aug 2026](https://www.jdpower.com/business/press-releases/2026-u-s-electric-vehicle-experience-evx-public-charging-study/)).
- ChargerHelp's 2025 reliability report found reported uptime of 98.7–99.9% while **only 71% of
  charging attempts succeeded** ([Business Wire, Sept 2025](https://www.businesswire.com/news/home/20250924845665/en)).

Uptime comes from what a charger says about itself. A charger can be "up" while the card reader
times out, the car and the charger fail to agree, or the session stops after a minute. Those
failures are what drivers remember, and uptime doesn't count them.

## What it does

- **Sits between chargers and their management system without changing charging.** An OCPP
  gateway relays every message first and copies it second, so the analytics can never stop a
  charge. It works in front of any charging station management system (CSMS).
- **Rebuilds every driver attempt**, including the ones that never become a transaction: a
  rejected card, an authorization nobody answers, a cable plugged in and pulled out.
- **Reports first-time charge success next to uptime**, per charger and per day, and links every
  number to the messages behind it.

![The dashboard for a simulated 40-charger fleet: 99.3% reported uptime next to 66.2% first-time charge success, daily trends, why first attempts failed, and the chargers where the two disagree most](docs/images/dashboard.png)

## What the demo shows, and what it doesn't

The demo is a **simulated** fleet of 40 chargers over 14 days. Its failure mix is configured,
shaped after the public reports above, so its success rate describes the scenario, not real
chargers. No operator, OEM or customer data is used, and no relationship with any of them is
implied.

| Seed 42, simulated, 40 chargers, 14 days | Reported uptime (NEVI formula) | First-time charge success | Attempts |
|---|---|---|---|
| Faithful simulation, in memory | 99.3% | 72.8% | 3,656 (one per driver intent) |
| The same fleet through the live stack, as on the dashboard | 99.3% | 66.2% | 4,054 |

The live run replays two weeks in under four minutes. OCPP gives a card tap no timestamp, so in a
compressed replay some tap-then-plug flows split into two attempts; with real chargers, both clocks
move together and this doesn't happen ([metric spec §9](docs/specs/metric-ftcsr.md)).

What it does prove:
- **Uptime can't see these failures.** The chargers stay online, so uptime reads 99.3% while
  roughly one first attempt in four (simulation) to one in three (live run) fails.
- **Every attempt is counted exactly once.** Each of the 3,656 simulated driver intents becomes
  exactly one attempt, none lost and none doubled. Property tests show the same holds under
  duplicated, reordered and replayed messages and reconnects.
- **Each attempt matches what the driver did.** The simulator records every intent it plays, and a
  verifier grades the pipeline against that record: all 3,656 attempts have the expected status,
  failure reason and first-attempt flag (`make accuracy SCENARIO=baseline`).
- **The live system matches its evidence.** The same fleet played through the real stack
  (gateway → WAL → Kafka → pipeline → Postgres → API): all 58,267 charger calls stored, 116,484
  records, gap-free. Replaying the stored evidence through the domain gives exactly what the live
  API serves: all 4,054 attempts identical, field by field. That check runs on every demo load.

Real data has started. UK law requires charging operators to publish live charger status as open
data, and a collector now reads three UK operators' feeds, keeping every response it reads as evidence
([ADR 0014](docs/adr/0014-open-data-collection.md)). It also reads the EU's equivalent, in the DATEX II
format AFIR requires, from Finland's national access point: 6,262 rapid charging points (the
collector asks only for 50 kW and above) on its first poll, 2026-12-23
([ADR 0017](docs/adr/0017-eu-afir-datex2-source.md)). Source: Fintraffic / digitraffic.fi, license
CC 4.0 BY ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)); statuses are translated to
OCPI's words. Each catalogue records the legal basis for its feeds, and each EU entry the licence and
attribution its access point asks for ([feeds](apps/open-data-collector/feeds/)). It publishes what
changed to Kafka from its own
log, so a broker outage delays publishing but never collection ([ADR 0016](docs/adr/0016-poll-log-as-outbox.md)).
The pipeline turns those facts into status time: how long each charging point spent in each
published status. Time the collector didn't see a feed (the laptop asleep, the internet down) is
kept apart as unobserved, never counted as any status ([spec](docs/specs/status-time.md)).
Rule packs read it: UK regulation 7 reliability, by the regulation and by the guidance's formula,
which disagree on unknown and blocked time ([spec](docs/specs/uk-reliability.md)), and how much of
AFIR's dynamic data a feed gives ([spec](docs/specs/eu-afir-data.md)). A report job puts them in one
anonymised report with data quality, and says whose doing each unobserved minute was: ours (the
collector off or offline), the feed's (it refused), or unclear. A feed is never blamed without a
refusal ([spec](docs/specs/open-data-quality.md)). Results are published once the collector has run
for a week; none are claimed yet.

Every failed attempt now gets an answer to who failed: the car, the charger, the power or the
service, or Unknown with the reason the evidence can't place it. Each answer comes with a ChargeX
MREC code where one applies, a recommended next action, and the charger events that decided it
([spec](docs/specs/fault-attribution.md)). The rules are written and versioned, not learned
([ADR 0012](docs/adr/0012-attribution-by-rules-not-a-model.md)). They're graded against labels
saying who really failed in each simulated fault, which no part of the pipeline can import
([spec](docs/specs/ground-truth.md)). Some faults look identical on the wire: a car that drops the
charging link and a charger whose modem drops it send the same messages, so the only correct answer
there is Unknown. In the mixed-faults scenario, all 1,475 failed attempts get the right answer: 100%
precision in every domain, 5.2% Unknown (exactly those look-alikes), and no power failure blamed on
the charger (`make accuracy`). The simulator and the rules share an author, so this shows the rules
are consistent with the evidence, not that they're right about real chargers. A second check uses
charger software and a CSMS written by others, EVerest behind the gateway and CitrineOS in front:
five scenarios injected through EVerest get the answers fixed before measuring, in CI on every PR
([ADR 0024](docs/adr/0024-a-real-charger-stack-in-ci.md)).

A site can run out of power without any fault code. For every charging session, the platform also
says whether the site could give it power: from the power the charger *offered* (never what the car
drew), against the most that charger has offered, and whether back-to-back sessions drained it
([spec](docs/specs/power-signals.md)). Attribution reads that verdict: a driver who got no energy,
with nothing from the car, at a site judged `Exhausted` is blamed on the power. The answer is marked
`confidence: pattern`, because it comes from the station's earlier sessions, not the attempt's own
messages ([ADR 0022](docs/adr/0022-diagnostics-waits-for-supply-verdicts.md)). In a scenario where
half the chargers run off a simulated on-site battery that queues drain, all 74 drivers a drained
battery turned away are judged `Exhausted`, no charger without a battery is ever judged to be
running dry, and every true power failure is blamed on the power: power recall went from 49.7% to
100%, and power failures blamed on the charger from 21% to 0% (542 of 543 failed attempts right;
`make accuracy SCENARIO=power-limited`). The other scenarios' answers didn't change, failure by
failure.

The answers are served, not only computed. The query API lists failed attempts with who failed, the
rule, the MREC code, the next action and the evidence (`GET /v1/failures`), and counts them by
domain and by rule (`GET /v1/fleet/attribution`). The dashboard's fleet page shows who failed and
the share left Unknown; each charger page lists its newest 200 attempts, each failed one with its
answer and what to do next once diagnostics has decided it ("waiting for diagnosis" until then), and
the rule and evidence a click away. On every load, `verify` reads the failures through the API and
requires every field of each one but its revision and evidence to equal a replay of the stored
evidence: the attempt, port, times and failure reason, and the answer (domain, confidence, MREC code
or why there is none, Unknown reason, rule, next action, policy). A different revision or evidence
is reported, not gated. When the stack holds only that run's chargers, it also requires the fleet's
report to equal the replay's.

The demo dashboard shows more Unknown answers than the simulation: 49% of 1,376 failed attempts
in the baseline fleet, against 28% of 978 offline. The difference is exactly the 398 extra attempts
a compressed replay creates (above): a card tap split from its plug-in, with nothing after it that
names a side, so Unknown is the right answer. Every other answer is the same as offline. The
offline 28% are failures whose evidence can't tell the sides apart, where only Unknown is right.

Who failed also decides what a US operator may subtract from downtime. NEVI (23 CFR 680.116)
requires each port to average above 97% uptime, and lets an operator exclude outages in permitted
categories, utility interruptions and vehicle faults among them, only if it can show the port would
otherwise have worked. The platform records every outage of every port, and excludes one only when
each failed attempt it began during was answered Power or Vehicle on direct evidence, and the port
came straight back up. Each exclusion names those attempts and their evidence, and each outage that
stays counted says why ([spec](docs/specs/nevi-uptime.md),
[ADR 0023](docs/adr/0023-nevi-exclusions-from-outage-segments.md)). In mixed-faults, 519 outages
are excluded, 889 of 10,850 outage minutes, so uptime goes from 99.33% to 99.38%. The verifier
checks each one against the faults the simulator played: all 519 began during a power fault, and no
outage a power fault began during a failed attempt was left counted. Maintenance, vandalism,
disasters and closed hours need operator records the platform doesn't have, so those outages stay
counted. The report is served at `GET /v1/compliance/nevi` and shown on the dashboard; reported
uptime stays the unexcluded figure.

Who pays checks the money. In the EU, public chargers of 50 kW and above installed since April
2024 must take card or contactless payment without a contract, and from 1 January 2027 so must
older ones on the trans-European road network (AFIR, Article 5(1)). A card charge is a hold the
provider places when the driver taps, then a capture of the price and a release of the rest. The
platform matches each hold to the attempt it paid for and, once the operator should have settled
it, checks four rules: money captured for an attempt that delivered nothing, a card held twice, a
capture beyond the hold, money still held. Each finding names the money to refund or release, with
its evidence ([spec](docs/specs/payment-assurance.md),
[ADR 0015](docs/adr/0015-payment-assurance-audits-never-bills.md)); the platform audits and never
moves money. Every scenario's drivers pay through a simulated card provider that gets one thing
wrong on some payments and records which in a ledger only the verifier reads. In the baseline, 228
of 1,930 holds have a fault, and all 228 are found with the right rule, money and attempt; none of
the 1,702 holds the provider settled right is flagged. That is £1,005.00 to refund and £6,403.51
to release. The findings are served at `GET /v1/payments/findings` and `GET /v1/payments/summary`
and shown on the dashboard, and in the demo `verify` requires each charger's findings to equal the
replay's.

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
`docker compose down`. Every port is published on `127.0.0.1` only.

The quickstart loads a small fleet (6 chargers, 2 days). To load the 40-charger fleet above
instead, about four minutes on a 4-thread laptop: `docker compose down --volumes`, then
`SCENARIO=baseline DEFAULT_TO=2026-03-16 docker compose up -d --wait`. `DEFAULT_TO` makes the
dashboard open on all 14 days; without it, it shows the quickstart's 2-day range.

To develop: `make bootstrap` installs the pinned Node 26 and pnpm, `make verify` runs the quality
gate, and `make demo SCENARIO=baseline SEED=42` reloads the stack from empty with that scenario.
No Docker? `make demo-offline SCENARIO=baseline` runs the same bounded contexts in memory, and
`make accuracy` grades them against the simulator's hidden fault labels. `make real-charger` runs
the real charger stack locally (opt-in: it pulls about 4.3 GiB of images once).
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
                 open-data collector (UK and EU feeds) ──▶ status-observations.v1 ──▶ charger-health: status time
                         Postgres + TimescaleDB ──▶ query API (OpenAPI 3.1) ──▶ dashboard
```

- **Attempts, not transactions.** A rejected card or an unanswered authorization never creates an
  OCPP transaction, yet it's exactly what drivers complain about. An attempt opens on the first
  sign of intent and is decided once by a versioned success policy (≥ 200 Wh and ≥ 2 min of
  charging within 15 min). First-time charge success rate (FTCSR) is the share of first attempts
  that succeed.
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
| Each attempt matches what the driver did | `make accuracy`: attempts graded against the simulator's per-intent record (3,656 of 3,656 baseline, 3,598 of 3,598 mixed-faults), with 16 mutations killed |
| Each failure gets the right answer | `make accuracy`: every failed attempt answered as the hidden labels require (1,475 of 1,475 mixed-faults, 978 of 978 baseline; 542 of 543 power-limited, the miss explained in the [spec](docs/specs/fault-attribution.md) §9); property tests for one answer per failure whatever the order of the three input topics; Stryker mutation score 93.76% on the diagnostics domain, run by CI on every PR, which fails below 80% |
| Power signals point at the drained sites | `make accuracy SCENARIO=power-limited`: 74 of 74 turned-away drivers judged `Exhausted`, and all 74 blamed on the power. The command fails on any `Depleting` or `Exhausted` verdict at a charger without a battery, and on any wrong answer inferred across sessions; a ground-truth test on a shorter run of the same scenario fails if any turned-away driver is judged otherwise or answered anything but Power |
| NEVI exclusions only with evidence | `make accuracy`: every excluded outage began during a fault of the side its category names, and every outage a power or vehicle fault began during a failed attempt is excluded (519 of 519 mixed-faults, 105 of 105 power-limited); property tests: excluded time never exceeds outage time, exclusions never overlap, every outage is excluded or counted with a reason |
| Every payment fault is found, and nothing else | `make accuracy`: every fault the simulated card provider injects is found with the right rule, money and attempt, and no hold it settled right is flagged (228 of 228 baseline, 225 of 225 mixed-faults, 185 of 185 power-limited); the summary query serves the ledger's money to the penny; a test replays a run with every webhook after every attempt, and the other way round, and gets the same answers; Stryker mutation score 96.64% on the payment-assurance domain, run by CI on every PR, which fails below 80%; live, `verify` requires each finding to equal the replay's |
| Works with charger software and a CSMS we didn't write | The real-charger CI job ([ADR 0024](docs/adr/0024-a-real-charger-stack-in-ci.md)): EVerest's charger software behind the unchanged gateway, CitrineOS in front, over the OCPP 2.1 they negotiate. Five scenarios played through EVerest's own interfaces get the answers fixed before measuring: a clean charge and an over-temperature derate succeed, a refused token is the service's, an under-voltage (CX006) is the power's, a pilot fault (CX014) is Unknown. The stored evidence replayed in memory gives the same answers, and a recorded run is a golden trace the unit tests replay |
| Boundaries hold | `pnpm arch`: 14 dependency-cruiser rules (one keeps the fault labels away from the pipeline), module README checks, context-map check |
| Contracts don't break | `pnpm contracts:check`: nine topics, FULL_TRANSITIVE compatibility |

`make verify` runs lint, architecture rules, contract checks, typecheck and 891 unit and property
tests. `make test-int` runs the integration tests against real Postgres (Testcontainers).
`make mutation` runs Stryker on the diagnostics and payment-assurance domains; it is slow on a
laptop, so CI runs it.

**Bugs the verification caught,** each fixed with a regression test:
- events dated before a charger's clock was known expired every pending call;
- replies to untracked calls were reported as anomalies;
- a 13 ms backwards step of the gateway's wall clock made the evidence replay invent a gap;
- the pipeline read its new topics' partition counts before the broker's metadata showed them, and
  exited on boot (found by the real charger stack);
- pruning a double tap's first hold a week after it was settled turned the second hold's
  `DoubleHold` into a `StaleHold` (found by grading payments);
- payment facts running more than a week ahead of the attempts they paid for let pruning drop a
  double tap's first hold, or a hold charged for nothing, before its attempt arrived, and nothing
  counted it (found by the live demo's `verify`; pruning now follows the slower input).

## Known limitations

- **The numbers above are simulated.** Real UK open status data is being collected; reports from
  it come later in M2.
- **One real charger stack, five scenarios.** CI runs open-source charger software (EVerest) and an
  open-source CSMS (CitrineOS) around the gateway, but EVerest's simulated hardware raises no fault
  that is the car's alone, its one charger fault our table knows derates rather than stops, and it
  reports eight MREC codes our table doesn't map yet ([ADR 0024](docs/adr/0024-a-real-charger-stack-in-ci.md)).
  The Vehicle and Charger domains are still measured on our simulator.
- **No TLS at the gateway yet.** It accepts `ws://` and passes charger credentials through to the
  CSMS. That's fine for a local, simulated stack, not for real chargers. See the
  [threat model](docs/threat-model.md); OCPP security profiles are M4.
- **Attribution is graded on simulated faults.** Our simulator emits the stop reasons and codes the
  rules read, so its score checks consistency, not real-world accuracy. The real charger stack's
  faults come from EVerest's own reporting, but its hardware is simulated too. The rule most
  likely to be wrong on real chargers blames the charger when it holds energy back, which a site
  power cap would also cause. A drained site battery is now caught first, from the supply verdicts,
  but a cap set by a CSMS is still blamed on the charger. Three MREC codes are still unverified
  against INL's table
  ([mapping spec](docs/specs/mrec-mapping.md)).
- **Power signals are tuned on simulated batteries.** They need chargers that report the power
  they offer, and a charging profile that lowers a site's limit session after session would look
  like a draining battery, so attribution would blame the power ([spec](docs/specs/power-signals.md)
  §9). If the verdicts run more than 10 minutes late, a drained driver's first answer is the one
  without them, corrected by a revision when the verdict arrives, as long as that's within the
  30-day retention.
- **NEVI exclusions need a failed attempt.** A power cut with nobody charging stays counted, and so
  do the categories that need operator records. No simulated vehicle fault takes a port down, so
  vehicle-fault exclusions are tested by unit tests only. A filing needs the calendar year per port;
  the report covers any range up to 400 days ([spec](docs/specs/nevi-uptime.md) §7).
- **Payments come from a simulated provider.** No real provider's webhooks are read yet, and v1
  reads no tariff: it flags money taken for nothing or beyond the hold, not a partial charge that
  was too high ([spec](docs/specs/payment-assurance.md) §10).
- **A car's own ID is kept only in transit.** With Autocharge, a car's MAC address arrives as its
  token. Ingestion pseudonymises it before anything is stored or published (ADR 0013), but the
  gateway's WAL and the `ocpp.frames.v1` topic hold the address for up to 30 days, and card UIDs
  are stored as received ([threat model](docs/threat-model.md)). No simulated driver uses
  Autocharge yet.
- **A single-node Compose stack**, for development and demos, not a production deployment.

## Status

| Milestone | Scope | |
|---|---|---|
| M0 Foundations | Repo, architecture rules in CI, Compose, ADRs | ✔ |
| M1 Truth | Gateway, ingestion, attempts and sessions, uptime, dashboard, verified demo | ✔ |
| **M2 Why charging fails** | Three questions, each answered with evidence. **Did it fail?** Real open status data from UK and EU operators. **Who failed?** The car, the charger, the power or the service. **Who pays?** No driver charged for a failed attempt. ([plan](docs/design/0002-m2-why-charging-fails.md)) | in progress |
| Later | Dispatch workflows (M3), OCPP security profiles (M4), scale and cost proof at 10k chargers (M5) | planned |

## Documentation

| | |
|---|---|
| [Design doc](docs/design/0001-charge-success-platform.md) · [M2 plan](docs/design/0002-m2-why-charging-fails.md) | Problem, goals, design, alternatives, risks, rollout · M2: did it fail, who failed, who pays |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Layers, modules, deployables, enforced rules, where each rule lives |
| [ADRs](docs/adr/README.md) | 24 decisions, from the in-path gateway to a real charger stack in CI |
| [FTCSR spec](docs/specs/metric-ftcsr.md) · [NEVI uptime spec](docs/specs/nevi-uptime.md) | Versioned metric definitions, worked examples, known biases |
| [Status time](docs/specs/status-time.md) · [UK reliability](docs/specs/uk-reliability.md) · [EU AFIR data](docs/specs/eu-afir-data.md) · [Open-data quality](docs/specs/open-data-quality.md) | Real open data: what the feeds published, the rule packs that read it, and whose doing the gaps were |
| [Ground truth](docs/specs/ground-truth.md) | Who really failed in each simulated fault, the faults only Unknown answers rightly, and how attribution is graded without grading our own exam |
| [Threat model](docs/threat-model.md) · [Vehicle identification](docs/specs/vehicle-identification.md) | STRIDE review of the gateway and data plane as built, with what's open · what a car's own ID may tell us, and what is kept |
| [Domain](docs/domain/) | [Event Storming](docs/domain/event-storming.md), [context map](docs/domain/context-map.md), [glossary](docs/domain/glossary.md), [aggregate canvases](docs/domain/aggregates/README.md) |
| [SLOs](docs/slo.md) · [capacity](docs/capacity.md) · [runbooks](docs/runbooks/README.md) | Operability |

Built by [Kachi Celestine](https://www.kachicelestine.com). Released under the [MIT licence](LICENSE).
