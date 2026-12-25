# Design doc 0002 · M2: why charging fails — did it fail, who failed, who pays

| | |
|---|---|
| Author | Kachi Celestine |
| Status | **Accepted, in progress.** Supersedes the M2 row of [design doc 0001](0001-charge-success-platform.md) §10. |
| Last updated | 2026-12-25 |
| Builds on | [FTCSR spec](../specs/metric-ftcsr.md) · [NEVI uptime spec](../specs/nevi-uptime.md) · [threat model](../threat-model.md) · ADRs 0006, 0008, 0009 |

## 1. Why this milestone

M1 measures what drivers experience: in a simulated fleet, chargers report over 99% uptime while
about one first attempt in four fails. Public data says the same of real networks: 12% of US public
charging visits end without a charge ([J.D. Power, Aug 2026](https://www.jdpower.com/business/press-releases/2026-u-s-electric-vehicle-experience-evx-public-charging-study/)),
and reported uptime of 98.7–99.9% sits next to 71% attempt success
([ChargerHelp 2025, via Business Wire](https://www.businesswire.com/news/home/20250924845665/en)).

Every failed visit raises three questions, and M2 answers each one with evidence:

| Question | Who asks it | What M2 builds |
|---|---|---|
| **Did it really fail?** | Regulators, drivers, anyone who doubts a 99% | Real, legally published charger status from UK and EU operators, measured the way each regulation defines reliability (§3) |
| **Who failed?** | Operator operations teams, car makers, site and energy teams | Each failed attempt attributed to the car, the charger, the power or the service, or Unknown with a reason (§4) |
| **Who pays?** | Drivers, payment and roaming teams | A check that no driver is charged for an attempt that delivered nothing, with every hold released and no double holds (§5) |

M1's demo numbers come from a configured failure mix. M2 makes the platform's claims rest on real
data where real data exists (§3), and on measured accuracy against hidden ground truth where it
doesn't (§4.4).

## 2. Goals and non-goals

### Goals
1. Measure **real chargers' reported reliability** from mandatory open data, with a data-quality
   report, under UK and EU rules.
2. **Attribute every failed attempt** to exactly one fault domain, or Unknown with a reason, with a
   ChargeX MREC code where one applies and an evidence bundle that is never empty.
3. Recommend **the next action** for each failure: remote reset, technician with an evidence pack,
   a case for the car maker's service team, or the site's energy team.
4. **Audit payments against attempts**: flag drivers charged for failed attempts, holds never
   released, and double holds, in money, with evidence.
5. Report through **region rule packs** (UK regulation 7, US NEVI, EU AFIR data duties), so a new
   region is a new pack, not a new design.
6. **Prove accuracy** against ground truth the pipeline can't see, and prove "works with any CSMS"
   with an open-source charger stack and an open-source CSMS.

### Non-goals (cut from M2, on purpose)
- **Billing or moving money.** Payment assurance audits; it never charges, refunds or sets tariffs
  (the platform is not a CSMS).
- **Dispatch workflows** (M3), **OCPP security profiles** (M4: the threat model lists what's open),
  **scale and cost proof at 10k chargers** (M5).
- **Machine learning.** Rules and counting are explainable, testable and enough to measure first
  (ADR 0012).
- **Battery health** and **bidirectional charging (OCPP 2.1)**. Different problems for different
  buyers.
- **Seeing the ISO 15118 conversation** between car and charger. The platform sits on the OCPP
  side (§4.1).

## 3. Did it really fail? Real open status data

### 3.1 What the law makes public
- **UK, Public Charge Point Regulations 2023, regulation 10.** Operators must publish each EVSE's
  status as open data, reflecting a change within 30 seconds, free and "without any requirement to
  agree to terms and conditions"
  ([regulation 10](https://www.legislation.gov.uk/uksi/2023/1168/regulation/10/made)). The
  regulation names no format or licence; the
  [guidance](https://www.gov.uk/government/publications/the-public-charge-point-regulations-2023-guidance/public-charge-point-regulations-2023-guidance)
  sets OCPI 2.2.1 and the Open Government Licence, applying since 24 November 2024.
- **EU, AFIR Article 20.** Since 14 April 2025, operators must make static and dynamic data
  (operational status, availability, ad hoc price) available through each member state's national
  access point ([Delegated Regulation 2025/671](https://eur-lex.europa.eu/eli/reg_del/2025/671/oj),
  [Implementing Regulation 2025/655](https://eur-lex.europa.eu/eli/reg_impl/2025/655/oj/eng)).
  Germany's coordination office reports that only a few operators provide the dynamic data so far
  ([Nationale Leitstelle](https://nationale-leitstelle.de/en/bestand-ausbau/afir/)).

Slice 1 checked the UK points against the regulation text and the guidance on 2026-12-22
([ADR 0014](../adr/0014-open-data-collection.md)). One difference matters: regulation 7(3) counts
unknown and blocked time as reliable, while the guidance's formula removes unknown, blocked,
planned and removed time from the denominator. Slice 2 computes both, each labelled with its
source. The EU points were checked against the texts on 2026-12-22, with the DATEX II adapter
([ADR 0017](../adr/0017-eu-afir-datex2-source.md)): Article 20 sets data duties (free and
unrestricted access, national access points, DATEX II from 14 April 2026, dynamic data updated
within a minute) but no reliability target, so EU feeds get the data-quality measures, not the
UK formula.

### 3.2 Design
- **New bounded context `open-data-ingestion`**, an anti-corruption layer like `ocpp-ingestion`.
  Adapters poll OCPI 2.2.1 Locations endpoints and a DATEX II national access point, and translate
  each EVSE status into a canonical `StatusObserved` fact with provenance: feed, fetch time, and the
  feed's own `last_updated`. It publishes `status-observations.v1`. No OCPI or DATEX II type leaves
  the module.
- **`charger-health` consumes it** and keeps status time per EVSE, the input to UK regulation 7:
  available, charging or reserved count as working; *unknown or blocked count as reliable*;
  inoperative or out of order count against; only access hours are assessed
  ([Part 3](https://legislation.gov.uk/uksi/2023/1168/part/3/made)). *Slice 2:* status time is
  implemented ([spec](../specs/status-time.md)); which statuses count, and access hours, are the
  rule packs' to apply, and the UK and AFIR packs are implemented in `compliance`
  ([UK](../specs/uk-reliability.md), [AFIR](../specs/eu-afir-data.md)).
- **Data quality is a first-class output**: feeds that stop updating, status older than the feed
  claims, EVSEs that vanish, and the share of time counted as reliable only because the status was
  unknown. A poller can't verify the 30-second rule below its own polling interval, and the report
  says so. *Slice 2c:* implemented ([spec](../specs/open-data-quality.md)): what each poll did,
  data quality, whose doing each unobserved minute was, and the anonymised report job; real results
  follow a 7-day run.
- **Licences and courtesy:** each feed's licence is recorded with its data; polling respects
  rate limits and conditional requests.
- **Anonymised results.** Published reports show aggregates only: no operator is named or ranked,
  and feed identifiers are replaced with keyed hashes. The repository stays brand-free.

### 3.3 What real status data can't show
Status is what a charger says about itself, not whether a driver charged. Real data gives
status-based reliability and data quality. Attempt-level truth still comes from simulation and
from the real charger stack (§4.4). The gap between "the feed said available" and "one visit in
eight fails" is the argument the project makes, and both sides are labelled with their source.

### 3.4 Gate
Slice 1 starts with a one-day check: are UK operator feeds and one EU access point reachable,
licensed for this use, and usable? The answer is recorded in ADR 0014 either way. If no feed is
usable, M2 continues on simulated status and the README says so.

**Result, 2026-12-22: passed for the UK.** Four operator feeds are usable without a key, three of
them with rapid chargers; one answered 401 and needs a key, so it is left out. One of the four
later answered 403 twice and is paused, so three are polled. The collector
(`apps/open-data-collector`) keeps every response body it reads in full (a body over its size
cap is abandoned unread) and records status changes
([ADR 0014](../adr/0014-open-data-collection.md)). It publishes them as `status-observations.v1`,
relayed from its poll log ([ADR 0016](../adr/0016-poll-log-as-outbox.md)). The EU access point
follows in the next pull request.

## 4. Who failed? The car, the charger, the power or the service

### 4.1 Fault domains, and what the platform can see

| Fault domain | Typical causes | Who fixes it |
|---|---|---|
| **Vehicle** | A handshake the charger can't complete, battery management refuses, the EV stops the session | The car maker (often a software update), or nobody: exclude it with evidence |
| **Charger** | Connector lock, cooling derate, power module or firmware fault, crash and reboot | The operator: remote reset, then a technician with the right part |
| **Power** | Site supply undervoltage or loss, a site power cap, a depleted on-site battery | The utility or site design: not a truck roll |
| **Service** | Authorization timeout, payment terminal, backend or roaming partner unreachable | The operator's software or a roaming partner |

Anything the evidence can't place is **Unknown, with the reason**. A guess is worse than Unknown:
blaming the car hides a broken charger, and blaming the charger sends a wasted truck.

The gateway sees OCPP between charger and CSMS, not the ISO 15118 or DIN 70121 conversation
between car and charger. Everything about the car arrives second-hand:

| Evidence | Source | Strength |
|---|---|---|
| Why a transaction stopped | 2.0.1 `TransactionEvent.stoppedReason` (for example `StoppedByEV`, `EVDisconnected`, `PowerLoss`, `GroundFault`, `EmergencyStop`, `DeAuthorized`); 1.6 `StopTransaction.reason` | Direct, when sent |
| What triggered an event | 2.0.1 `triggerReason` (for example `EVCommunicationLost`, `EVConnectTimeout`, `AbnormalCondition`) | Direct, but "communication lost" can be either side |
| Fault codes | 1.6 `StatusNotification.errorCode` and `vendorErrorCode`; 2.0.1 `NotifyEvent`; ChargeX MREC codes where sent | Direct |
| Power offered vs drawn | `MeterValues`: `Power.Offered`, `Power.Active.Import`, `SoC` | Inferred: derating is visible, its cause isn't |
| Station-wide pattern | Every EVSE at a site failing or derating together | Inferred: points at power or the site |
| Which car | An Autocharge `idToken` of type `MacAddress`, or a device-model component the charger maker chose to publish | Often missing (§4.5) |

The enum values above come from generated typings. Slice 3 checked them against the OCA's OCPP
2.0.1 JSON schemas on 2026-12-23; they match ([ground-truth spec](../specs/ground-truth.md) §7). The design rule: **per-attempt evidence decides when it is direct; population
evidence decides when it is not; otherwise the answer is Unknown.**

### 4.2 Attribution
- **`FailureCase`** (new context `diagnostics`), one per failed attempt, created by
  `ClassifyFailure` when `attempts.v1` reports a failure. `AttributionPolicy v1`, a pure, versioned
  rule set, returns one fault domain (or Unknown with a reason), an MREC code (or `unmapped` with a
  reason), the evidence bundle by reference, a confidence (`direct`, `pattern` or `none`), and a
  **recommended next action**.
- Example rules, written out in `docs/specs/fault-attribution.md`:
  - `stoppedReason = PowerLoss`, or MREC CX015 → Power, `direct`;
  - every EVSE at the station stops within the same minute with no hardware fault → Power, `pattern`;
  - MREC CX001 ConnectorLockFailure → Charger, `direct`;
  - authorization never answered (no `Authorize` response) → Service, `direct`;
  - `StoppedByEV` within 60 s of start with no charger fault → Vehicle, `direct`;
  - `EVCommunicationLost` and nothing else → Unknown ("either side can lose communication").
- **Errors are not symmetric.** v1 prefers Unknown to any attribution below its evidence
  threshold, and the confusion matrix reports each cross-domain error separately.
- **Reclassification appends** a `FailureReclassified` event; it never overwrites.
- **Power signals** come from `charger-health` on `signals.v1`: derating with no charger fault,
  derating that tracks back-to-back sessions (a depleting on-site battery), site-wide simultaneity.
  A session at a fraction of the promised power still succeeds under `success-policy/v1`, so M2
  reports a **delivered-power ratio** next to FTCSR, never folded into it.

*Slice 4 (2026-12-23), [spec](../specs/fault-attribution.md):*
- **What v1 does.** Ordered rules over stop reasons, boot reasons, fault codes and suspension
  states; the first match wins. Each failure case gets a domain or Unknown with one of 11 reasons,
  an MREC code or the reason none applies, a next action and its evidence. Rules, not a model
  (ADR 0012).
- **Where it differs from the examples above.**
  - No pattern rules yet: site-wide simultaneity and power signals need `signals.v1`.
  - `StoppedByEV` decides Vehicle whenever it comes, with no 60-second condition: v1 keys on no
    amounts or durations.
  - An unanswered authorization cites no MREC code. The example first cited CX009, which MREC
    describes as a driver who doesn't authorize in time ([mapping spec](../specs/mrec-mapping.md)
    §2.1).
- **`FailureCase` sits inside a per-station aggregate** (ADR 0020): the attempt and its evidence
  arrive on two topics keyed by station, in no particular order.
- **Measured.** All 1,475 failed attempts in mixed-faults get the expected answer: 100% precision in
  every domain, Unknown 5.2% (the twins' floor), no power failure blamed on the charger.
- **Slice 4b.** The Postgres store (one contract suite against it and the in-memory store), the
  Kafka wiring (one consumer group on both topics, co-partitioned, checked at startup) and live
  equals replay for each failure's answer.
- **Slice 4c (2026-12-24), [spec](../specs/power-signals.md).** `charger-health` judges every ended
  session's supply from the power the charger *offered*, never the power the car drew, against the
  most that station has offered, and publishes one summary per transaction on `signals.v1`
  (ADR 0021). On the new `power-limited` scenario (half the chargers behind a simulated on-site
  battery, with queues) all 74 drivers a drained battery turned away are judged `Exhausted`, and no
  grid-only charger in any scenario is judged `Depleting` or `Exhausted`.
  - **Where it differs from the plan above.** OCPP doesn't carry the vehicle's power request, so the
    delivered-power ratio can't be computed. M2 reports an **offered-power ratio** instead (power
    offered ÷ the station's best, weighted by time), under its own name (power spec §6).
    Site-wide simultaneity is per station for now: the platform has no data on which stations share
    a site.
  - **The "before" for slice 4d.** attribution/v1 answers 49.7% of `power-limited`'s Power failures
    correctly, and blames the charger for 21.1% (the limit is 2%): drained-battery sessions on OCPP
    2.0.1 read as the charger holding energy back.
- **Slice 4d (2026-12-24), [spec](../specs/fault-attribution.md) v2.** Diagnostics reads
  `signals.v1` as a third input of `StationDiagnosis` (ADR 0022). A failed attempt whose
  transaction ended waits for that transaction's verdict, matched by the end's seq, for up to 10
  minutes of charger time; a verdict that comes later reclassifies. `attribution/v2` adds the first
  pattern rule, `power.supply-exhausted`: Power when the supply was `Exhausted`, nothing flowed and
  nothing on the car's side explains it.
  - **Measured** on `power-limited`: Power recall 49.7% → 100%, Power blamed on the charger 21.1% →
    0%, right answers 86.2% → 99.8%, and 74 of 74 pattern answers right. `mixed-faults` and
    `baseline` give the same answer, revision and evidence for every failure.
  - **Where it differs from the plan above.** Only the supply pattern: site-wide simultaneity still
    needs site data. The rule is limited to sessions that delivered nothing; a drained site that cuts
    a session short still reads as either side.
- **Slice 5a (2026-12-24): mutation testing.** Stryker runs on the whole diagnostics domain in CI,
  which fails below 80%. The first run scored 76.72%; its survivors were gaps in the tests, none a
  defect in the code. 39 tests later CI scores 93.76%, and each of the 59 survivors is accounted for
  (fault-attribution spec §10). That meets the mutation half of exit criterion 5.
- **Slice 5b (2026-12-24): who failed, served.** The query API serves each failure case
  (`/v1/failures`) and the attribution report (`/v1/fleet/attribution`). The dashboard shows who
  failed across the fleet and which rule answered, and on each charger page (its newest 200
  attempts) each failed attempt's answer and next action, with the rule and evidence a click away.
  `verify` reads the failures through the API instead of the database, and checks the fleet's report
  against them when the stack holds only that run's chargers, so live equals replay now covers
  what a user sees. One default policy is shared by every composition root, so the pipeline and the
  API can't name different versions.
- **Slice 5c (2026-12-24): NEVI exclusions, [spec](../specs/nevi-uptime.md) v2.** The
  `us-nevi-680.116@v1` pack of §6. Charger-health records **outage segments**, each port's maximal
  intervals in `Down` or `Offline`, in the same transaction as its uptime accruals. Compliance joins
  them to diagnostics' failure cases when a report is asked for, by place and time, and stores
  nothing (ADR 0023). A segment is excluded only when every case about it is `direct` and in one
  excludable domain and the segment is the whole outage: it came from no other outage state and
  went straight back to `Up`. Every other segment stays counted with a reason. The API serves the
  report (`/v1/compliance/nevi`), the dashboard shows uptime with and without exclusions, and
  `verify` checks the live report against the replay's.
  - **Measured** on `mixed-faults`: 519 exclusions, 889 of 10,849.5 outage minutes, uptime 99.3262% →
    99.3814%. Graded against the faults the simulator played, no exclusion is wrong, and every outage
    a power or vehicle fault began during a failed attempt is excluded (also 105 of 105 on
    `power-limited`). `make accuracy` fails on a wrong exclusion.
  - **Where it differs from the plan above.** No `OutageRecord` aggregate: the pack decides nothing
    over time, so there is no state to guard (ADR 0023). An outage with no failed attempt under way
    stays counted, even after a power cut; no simulated vehicle fault takes a port down, so
    vehicle-fault exclusions are tested by unit tests only.

### 4.3 Stretch: car × charger incompatibilities
If slices 2–4 finish early: a read model counting first-attempt outcomes per vehicle cohort ×
charger model and firmware, with Wilson intervals. A cell significantly below both its row and its
column is an **incompatibility**: the car works elsewhere, the charger works with other cars,
together they fail. Cells below a minimum sample are never flagged.

### 4.4 Ground truth, without grading our own exam
The simulator and the rules have the same author, so accuracy measured on the simulator could
flatter the rules. Four safeguards:
1. **Labels the pipeline can't see.** Fault labels live only in the run manifest, read only by the
   verifier. A dependency-cruiser rule forbids any module or app from importing them.
2. **Targets fixed before measuring** (§7), and the full confusion matrix published either way.
3. **Deliberately ambiguous scenarios** whose correct answer is Unknown.
4. **A real charger stack.** EVerest (open-source charger software, run as software-in-the-loop)
   behind the gateway, with CitrineOS (an open-source CSMS) in front, as a CI job. Faults injected
   on the EVerest side must be attributed correctly. This also turns "works with any CSMS" from a
   claim into a test.

Injected faults: vehicle handshake failures and battery-management refusals, connector and cooling
faults, firmware crashes, site undervoltage and power loss, on-site battery depletion under
queues, and authorization and payment timeouts. Existing behaviours such as `earlyStop` and
`noEnergy` get a true domain. The simulator also starts recording the expected outcome of every
driver intent, so the README can report measured accuracy instead of a configured rate.

*Slice 3 (2026-12-23), [spec](../specs/ground-truth.md):*
- **Labels sit apart from the manifest.** They live in the verifier's own module, joined to the
  manifest by behaviour, rather than in the manifest itself. The pipeline sees neither, and one label
  per behaviour can't drift between runs.
- **Twins.** Three groups of evidence twins make the "deliberately ambiguous" cases exact: identical
  frames, proven by test.
- **Measured.** Attempt inference matched every expected attempt on `baseline` (3,656) and
  `mixed-faults` (3,598). 5.2% of mixed-faults' 1,475 failed attempts can only be answered Unknown.
- **Deferred.** On-site battery depletion moves to slice 4, with the power signals that could detect
  it: one derated session looks like a car that draws slowly. Payment timeouts belong to slice 7.

*Slice 6 (2026-12-25), [ADR 0024](../adr/0024-a-real-charger-stack-in-ci.md):*
- **The chain.** EVerest's demo images (the charger software as software-in-the-loop, with simulated
  hardware and car) behind the unchanged gateway, CitrineOS v2.1.0 in front, over the OCPP 2.1 the
  two negotiate. CI runs it on every PR; `make real-charger` runs it on a laptop. The job's driver
  plays five scenarios through EVerest's own MQTT interfaces and holds their labels; the pipeline
  sees only OCPP.
- **Measured** (three CI runs, 2026-12-25): all five got the answers fixed before measuring, every
  time. A clean three-minute charge and an over-temperature derate succeeded (503 and 470 Wh in the
  run whose trace is committed). A token CitrineOS doesn't know was refused: the service.
  EVerest's under-voltage reported CX006 and faulted the EVSE: the power. Its pilot fault reported
  CX014: Unknown, with the code. The stored evidence, replayed in memory, gives the same attempts and
  answers, and that run is a golden trace the unit tests replay.
- **What it found.** Two faults of our own: the pipeline read its new topics' partition counts
  before the broker's metadata showed them, so it could exit on boot (`ensureTopics` now waits for
  them), and the run script restarted the gateway under the charger. Two mistakes in the first
  plan: CitrineOS rejects a malformed ISO 14443 token as a protocol error (which the pipeline rightly
  answered `service.authorization-unanswered`), and EVerest's high temperature derates rather than
  faulting. The charger and CSMS negotiated OCPP 2.1, not 2.0.1. And one question for the next
  policy: EVerest reports the car as `SuspendedEV` when its own EVSE faults, so without its fault
  codes the rules would blame the car ([fault-attribution spec](../specs/fault-attribution.md) §7).
- **Where it differs from the plan above.** No vehicle-side fault: EVerest raises none that is the
  car's alone. No charger-side failure: the one charger code both EVerest and our table know
  derates, and eight codes EVerest reports aren't mapped yet ([MREC spec](../specs/mrec-mapping.md)
  §4). Those two domains stay measured on our simulator.

### 4.5 Vehicle identification and privacy
A **vehicle cohort** is the best available signature, with its provenance: the vendor prefix (OUI)
of an Autocharge MAC address; else protocol and voltage class, where published; else
**unidentified**. A MAC address identifies a car and so its owner, so the platform never keeps it.
ADR 0013 decided where: ingestion pseudonymises a vehicle ID before a frame is stored or read,
keeping the 24-bit prefix (only for a universally administered address) and a keyed digest.
`charger-events.v1` carries the signature, never the address. Only the transit copies keep the
address: the gateway's WAL until a frame is mirrored, and `ocpp.frames.v1` for its 30 days
([vehicle-identification spec](../specs/vehicle-identification.md)). Raw frames keep no retention
limit: they stay the evidence store. Cohorts in simulation use addresses no vendor owns.

## 5. Who pays? Payment assurance

### 5.1 Why
Drivers pay at public chargers through a card pre-authorisation hold that should become the
session's cost or be released. When no energy is delivered, the whole hold should be released, and
paying through an app while also tapping a card can create two holds
([Best Chargers guide](https://www.bestchargers.co.uk/public-charger-takes-payment-no-charge/)).
In the EU, from 1 January 2027, publicly accessible chargers of 50 kW and above on the TEN-T
network must take card or contactless payment, including chargers installed before 13 April 2024
([AFIR](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32023R1804)). More
terminals mean more holds, and more chances to take money for a charge that never happened.

### 5.2 Design
- **New bounded context `payment-assurance`.** It consumes `attempts.v1` and `sessions.v1`, plus
  payment events (hold, capture, release, refund) through a `PaymentEventFeed` port. In this repo
  the adapter is a simulated payment provider's webhook stream. Real sources would be a payment
  provider's webhooks, OCPI CDRs, or the charger's payment-terminal messages; which OCPP messages
  carry those is checked before the port is final.
- **`PaymentCase`**, one per attempt with payment activity. Invariants:
  - every hold ends exactly once, captured or released, within a configured window;
  - a capture never exceeds its hold;
  - no capture when the attempt failed under the success policy (a zero-energy capture is a
    finding, not a sale);
  - at most one active hold per attempt; a second is a `DoubleHold` finding;
  - money is conserved: holds = captures + releases + still open, in minor units with currency;
  - webhook processing is idempotent under duplicates and reordering.
- **Findings** on `payment-findings.v1`: `ChargedForFailedAttempt`, `StaleHold`, `DoubleHold`,
  `CaptureExceedsHold`, each with the amount, the attempt's evidence and a recommended refund.
  The module recommends; it never moves money.
- **Scenarios:** payment timeout, double tap, a capture bug on zero-energy sessions, holds never
  released.

*Slice 7 (2026-12-25), [spec](../specs/payment-assurance.md), ADR 0015:*
- **`StationPayments`, not `PaymentCase`.** A hold can arrive before its attempt, after it, or
  match no attempt at all, and a second hold must find the first. So holds, attempts and sessions
  are entities in one per-station aggregate, as failure cases are (ADR 0020). A case per attempt
  had nowhere to keep a hold that matches none.
- **`sessions.v1` is needed, not optional.** An attempt is decided `Succeeded` about two minutes
  into charging, so its decision is no settle deadline. Only the session's end says when the driver
  stopped, and only its final energy says whether anything was delivered.
- **The port is a published language,** `payment-events.v1`, not an in-process feed: each source
  gets its own adapter in front of the topic, so the consumer doesn't change when a source is added.
- **Where the invariants above changed.**
  - "Every hold ends within a window" became a check, `StaleHold`: money still held at the settle
    deadline, which is the session's end plus 15 minutes. A long session is not stale.
  - "A capture never exceeds its hold" and "no capture on a failed attempt" are findings, not
    invariants: the module audits a provider it doesn't control, so the facts say what happened
    and the findings say what was wrong with it.
  - Conservation needs a fourth term, *overrun*, for captures and releases beyond the hold:
    authorised + overrun = captured + released + open.
- **One finding per hold, with a status:** `Open`, `Resolved` once the money came back, or
  `Withdrawn` once a late fact means no rule applies.
- **Built in the first pull request:** the domain, the Postgres and in-memory stores (one contract
  suite), the two contracts and the inbound adapters.
- **Built in the second (7b):** the pipeline wiring, with a tick for quiet stations; a simulated
  card-payment provider with the scenarios planned above, five labelled faults in all; and the
  grader. Grading found a bug the unit tests had missed: pruning a double tap's settled first hold
  a week on turned its `DoubleHold` into a `StaleHold`. Pruning now never changes an answer. On
  `payment-faults` all 228 injected faults are found with the right kind, money and attempt, and
  none of the 1,794 holds settled right is flagged.
- **Built in the third (7c):** every scenario's fleet pays by card, so attribution and payments
  are graded on the same runs, with every attempt and answer unchanged. The demo seed publishes
  each charger's webhooks as its clock passes their delivery time, because a run that compresses
  days into seconds and publishes them at the end would leave them past the retention, too late
  to count. `verify` replays each webhook where it was sent and requires the live findings and
  summary to equal the replay's. The query API (`/v1/payments/summary`, `/v1/payments/findings`)
  and a who-pays view on the fleet and charger pages complete the slice. The live check found what
  offline grading couldn't: payments reach Kafka directly while attempts go through the pipeline,
  so in a compressed run they ran more than the 7-day retention ahead, and pruning by the faster
  input got 15 of 226 findings wrong or lost them. Pruning now follows the slower input (spec §8).

## 6. Region rule packs

Reliability is defined differently in each jurisdiction. `compliance` (new context) holds each
definition as a **versioned, pure policy** with its own spec and hand-computed fixtures:

| Pack | Measures | Spec |
|---|---|---|
| `uk-pcpr-2023-reg7@v1` | Rapid-network reliability from EVSE status time; unknown and blocked count as reliable (regulation 7(3)), with the guidance's formula, which excludes them, shown alongside; access hours only | [`docs/specs/uk-reliability.md`](../specs/uk-reliability.md) |
| `us-nevi-680.116@v1` | Port uptime above 97%; exclusions only in a permitted category and with evidence | [`docs/specs/nevi-uptime.md`](../specs/nevi-uptime.md) |
| `eu-afir-art20-data@v1` | Completeness and freshness of the dynamic data operators must publish | [`docs/specs/eu-afir-data.md`](../specs/eu-afir-data.md) |

Each report shows its regulation's number next to attempt success, so the gap is visible. NEVI
exclusions follow the spec's permitted categories: utility interruption, vehicle fault, scheduled
maintenance, vandalism, natural disaster and hours outside operation. Each needs evidence that
the port would otherwise have worked. M2 can evidence two of them from charger data: utility
interruption (Power) and vehicle fault (Vehicle), each with `direct` evidence and a link to its
evidence bundle. The other four need operator records (maintenance schedules, incident reports,
opening hours), which M2 doesn't ingest. Those outages stay counted, the conservative choice, until
such a feed exists. Adding a region means adding a pack, a spec and fixtures.

## 7. Exit criteria

**Did it fail?**
1. ADR 0014 records the feeds used, their licences and the polling policy, or why none was usable.
2. At least one real feed measured for at least 7 days: a regulation 7 reliability report and a
   data-quality report, reproducible from the stored snapshots, anonymised.

**Who failed?**
3. Every failed attempt has exactly one domain or Unknown with a reason; the evidence bundle is
   never empty; the policy version is recorded; reclassification only appends (property tests).
4. On the seeded mixed-fault scenario: per-domain precision ≥ 90% and recall ≥ 80%, Unknown ≤ 10%,
   Power misattributed to Charger ≤ 2%. Targets set now, before measuring; the matrix is published
   either way.
5. Live equals replay for `failures.v1`; mutation score ≥ 80% on the diagnostics domain (Stryker).
6. The EVerest → gateway → CitrineOS job passes in CI and attributes its injected faults
   correctly.

**Who pays?**
7. Every injected payment fault is found, with no findings on clean sessions; money conservation
   and idempotency hold under property tests.

**All of M2**
8. The UK, NEVI and AFIR packs match their hand-computed fixtures.
9. ADRs 0012 (rules, not ML), 0013 (vehicle identification and privacy), 0014 (open-data
   collection) and 0015 (payment assurance audits, never bills) merged.
10. The threat model is updated for the open-data collector and the payment feed.

## 8. Slices

| # | Slice | Estimate |
|---|---|---|
| 1 | Open-data gate (ADR 0014); `open-data-ingestion` with OCPI and DATEX II adapters; `status-observations.v1` | 4 days |
| 2 | Status time in `charger-health`; `compliance` with the UK and AFIR packs; data-quality report | 3 days |
| 3 | Labelled fault injection and per-intent expected outcomes in the simulator; the no-peeking rule | 3 days |
| 4 | `diagnostics`: `FailureCase`, `AttributionPolicy v1`, MREC mapping spec, `failures.v1`, next actions; power signals on `signals.v1` | 5 days |
| 5 | Attribution report in `verify`, Stryker, API and dashboard "who failed" view, NEVI exclusions | 3 days |
| 6 | EVerest and CitrineOS in a Compose profile and a CI job | 3–5 days |
| 7 | `payment-assurance`: `PaymentCase`, simulated provider feed, findings, scenarios | 5 days |
| 8 | Hosted read-only demo (a static snapshot of a seeded run), case study, README results | 4 days |

About seven weeks of focused work. Order: 1–2 first (real data changes the README most), then 3–6,
then 7, then 8. The stretch in §4.3 fits only if slices 3–5 finish early.

## 9. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Open feeds are hard to find, need registration, or are too stale to use | Medium | High | The day-one gate (§3.4); one usable feed is enough for v1; the fallback is stated in the README |
| The collector must run for days without gaps | High | Medium | Gaps are measured and reported, never hidden; hosting decided at the gate |
| Real chargers report too little about the car | High | High | Unknown is a first-class answer; the unidentified share is reported |
| Rules tuned to the simulator, not reality | High | Medium | §4.4: hidden labels, fixed targets, ambiguous scenarios, the EVerest job |
| The OCPP-to-UK-status mapping is contested | Medium | Medium | Written spec with worked examples; the mapping is versioned like the success policy |
| Scope grows past seven weeks | Medium | High | §2 non-goals; the stretch only if early; each slice ships on its own |

## 10. Open questions

1. Where does the collector run for a week or more: a laptop with reported gaps, or a small cloud
   instance? Decided at the gate, because the second has a running cost. *Gate decision:* the
   laptop for now, with gaps measured and reported; a cloud instance stays open (ADR 0014).
2. Which vehicle details do real OCPP 2.0.1 chargers publish in practice? Check the OCA
   specification and EVerest's device model before relying on anything beyond Autocharge.
3. Which OCPP messages carry payment-terminal outcomes, and does the payment port need them, or
   are provider webhooks and CDRs enough? *Answered (ADR 0015):* OCPP 1.6 and 2.0.1 carry no
   payment messages; OCPP 2.1 adds `NotifySettlement`. Webhooks and CDRs are enough for v1, and
   every source maps to the same `payment-events.v1` facts through its own adapter, so the port
   doesn't depend on which a station has.
4. Should a session at a fraction of the promised power ever count as a failed attempt? A v2
   success policy, decided with the delivered-power data in hand.
