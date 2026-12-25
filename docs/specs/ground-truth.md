# Verification spec: ground truth for "who failed"

- Status: **v1, in force** · 2026-12-25
- Code: [`behaviors.ts`](../../packages/testing/src/behaviors.ts) (what each fault puts on the wire),
  [`fleet.ts`](../../scenarios/src/fleet.ts) (the run manifest),
  [`labels.ts`](../../scenarios/src/ground-truth/labels.ts) (who really failed),
  [`verify.ts`](../../scenarios/src/ground-truth/verify.ts) (grading),
  [`nevi.ts`](../../scenarios/src/ground-truth/nevi.ts) (grading NEVI exclusions),
  [`payments.ts`](../../scenarios/src/payments.ts) (the simulated card-payment provider, with its
  knobs in [`payments-spec.ts`](../../scenarios/src/payments-spec.ts)),
  [`live-payments.ts`](../../scenarios/src/live-payments.ts) (its webhooks in a live run) and
  [`ground-truth/payments.ts`](../../scenarios/src/ground-truth/payments.ts) (grading payment findings),
  [`accuracy.ts`](../../scenarios/src/cli/accuracy.ts) (`make accuracy`)
- Owner: the scenario verifier. It is test infrastructure, not a bounded context.
- Design: [design doc 0002](../design/0002-m2-why-charging-fails.md) §4.4

The simulator and the attribution rules have the same author, so accuracy measured on the
simulator could flatter the rules. This spec defines what attribution is graded against, and the
guards that keep that grading honest:
- labels the pipeline can't import;
- faults whose only correct answer is Unknown;
- per-intent expectations, recorded as the simulator plays them.

## 1. Three pieces, kept apart

| Piece | What it holds | Where | Who may read it |
|---|---|---|---|
| Behaviours | The frames one driver intent puts on the wire, and the attempts M1 should count | `packages/testing` | Anyone |
| Run manifest | Which behaviour was played on which charger and EVSE, from when to when | Returned by `playCharger` and `playOffline` | The verifier. It is never given to the pipeline |
| Labels | Who really failed, and the answer a correct attribution gives | `scenarios/src/ground-truth/` | The verifier only (§5) |

## 2. The labels (v1)

Each behaviour that fails an attempt has one label: the true domain (Vehicle, Charger, Power or
Service), the true cause, and the ChargeX MREC code for that cause where one applies. The domain is
who failed in the simulation, not who a driver would blame.

| Behaviour | True cause | Domain | MREC | Evidence on the wire, 1.6 · 2.0.1 | Expected answer, 1.6 · 2.0.1 |
|---|---|---|---|---|---|
| `authRejected` | The card was refused | Service | — | `Authorize` answered `Blocked` | Service · Service |
| `tapRejectedThenPlug` | The card tapped before plugging in was refused | Service | — | `Authorize` answered `Invalid` | Service · Service |
| `authTimeout` | Authorization never answered | Service | — | `Authorize` without a reply | Service · Service |
| `retryAfterRejection` (first attempt) | The first card was refused; a retry charged | Service | — | `Authorize` answered `Blocked` | Service · Service |
| `connectorFault` | The connector lock failed | Charger | CX001 | `Faulted`, `ConnectorLockFailure`, `CX001` · `NotifyEvent` `techCode` `CX001`, `Faulted` | Charger · Charger |
| `overheat` | The charger overheated | Charger | CX003 | `Faulted`, `HighTemperature`, `CX003` · `techCode` `CX003`, `Faulted` | Charger · Charger |
| `firmwareCrash` | A watchdog restarted crashed firmware | Charger | — | Link dies; stop reason `Reboot` · boot reason `Watchdog`, `stoppedReason` `Reboot` | Charger · Charger |
| `powerModuleFailure` | A power module failed: the charger offered its rating and delivered nothing | Charger | — | Zero energy at the full offer, no suspended status · `chargingState` `SuspendedEVSE` | **Unknown** · Charger |
| `chargerScreenFrozen` | The screen froze, so the driver left | Charger | — | Twin of `plugAndLeave` | **Unknown** · **Unknown** |
| `chargerCommLost` | The charger's power-line modem dropped the link | Charger | — | Twin of `earlyStop` | **Unknown** · **Unknown** |
| `powerLoss` | The site's supply was cut mid-session | Power | CX015 | Link dies; after the reboot, stop reason `PowerLoss` · `stoppedReason` `PowerLoss` | Power · Power |
| `undervoltage` | The supply sagged below the charger's limit | Power | CX006 | Voltage 196 V, `UnderVoltage`, `CX006` · voltage 196 V, `techCode` `CX006`, `stoppedReason` `PowerQuality` | Power · Power |
| `siteDepleted` | Back-to-back sessions drained the site's battery, so the charger offered nothing | Power | — | Zero energy, `Power.Offered` 0 W · `chargingState` `SuspendedEVSE`, `Power.Offered` 0 W | Power · Power |
| `evRefusal` | The car's battery management stopped charging | Vehicle | — | `SuspendedEV` status · `chargingState` `SuspendedEV`, `stoppedReason` `StoppedByEV` | Vehicle · Vehicle |
| `noEnergy` | The car drew no energy | Vehicle | — | Zero energy, no suspended status · `chargingState` `SuspendedEV` | **Unknown** · Vehicle |
| `plugAndLeave` | The car never started its charging handshake | Vehicle | — | Plug-in, two quiet minutes, unplug | **Unknown** · **Unknown** |
| `earlyStop` | The car dropped the charging link a minute in | Vehicle | — | 150 Wh, then "EV disconnected" with no fault (2.0.1 trigger `EVCommunicationLost`) | **Unknown** · **Unknown** |

A test pins the evidence column: each decidable fault must send the values listed for its version.

Choices in v1:
- **A refused card is Service.** The authorization service decided. Whether it decided rightly
  isn't on the wire.
- **The car side gets `plugAndLeave` and `earlyStop`.** Their charger-side twins make the expected
  answer Unknown either way (§3), so the label matters only for the confusion matrix.
- **MREC codes are unverified here.** They are the codes the simulator already sends. INL's MREC
  page rendered with an empty body over the DevTools Protocol on 2026-12-23, twice, so the codes
  weren't checked against it. Slice 4's [MREC mapping spec](mrec-mapping.md) checked them as far as
  it could and lists what is still unverified. One label changed: `authTimeout` cited CX009, which
  MREC describes as a driver who doesn't authorize in time, not a backend that never answers.
- **A drained battery is Power** (slice 4c). The simulator plays `siteDepleted` only at a battery
  site that is refusing new sessions (§6). The offer of 0 W tells it from `powerModuleFailure`,
  which offers its rating, so the two are not twins and the expected answer is Power in both
  versions. A rule can decide it only from the sessions before it, which charger-health's power
  summaries carry ([power-signals spec](power-signals.md)).

## 3. Evidence twins and the expected answer

**Definition.** Two behaviours are evidence twins in a protocol version when they put identical
frames on the wire in that version. Card tokens are set aside: the pipeline sees them only hashed,
and the hash is unique per intent, so a token's text is no evidence.

**Rule.** A behaviour's expected answer is its true domain, unless it has a twin in that version
with a different domain. Then the expected answer is **Unknown**.

**Why.** A rule sees only the frames. Given identical frames it must give one answer, and whichever
domain it picks is wrong for the other twin. Unknown is the only answer right for both. Picking the
twin that is more common in a scenario would fit the scenario's mix, not the evidence. The answer
doesn't depend on whether the twin occurs in a given scenario: the evidence alone decides.

| Twins | Versions | Why the wire can't tell them apart |
|---|---|---|
| `plugAndLeave` = `chargerScreenFrozen` | 1.6, 2.0.1 | Neither the car's handshake nor the screen is reported over OCPP |
| `earlyStop` = `chargerCommLost` | 1.6, 2.0.1 | "Communication lost" can be either side's link |
| `noEnergy` = `powerModuleFailure` | 1.6 | 2.0.1 says who held energy back (`SuspendedEV` or `SuspendedEVSE`); this 1.6 charger sends no suspended status |

**Keeping twins honest:**
- Each group shares one code branch in `perform`, and a test proves the frames identical in each
  listed version.
- A test proves that no other pair with different domains is identical in either version: there
  are no undeclared twins.
- Mid-session faults share their incidental amounts: 30 s and 100 Wh at 12 kW before the fault,
  and a two-minute outage for both reboots. Only the fault's own evidence differs.

**The limit.** Twins are defined by exact equality. Two behaviours that differ only in incidental
detail would count as decidable, and a rule could learn that detail. That's why incidental amounts
are shared. A rule that keys on them is a defect; neither `attribution/v1` nor `attribution/v2`
keys on any. v2 reads offered power only through charger-health's supply verdict, which judges the
supply itself, and the 1.6 twins offer the same power ([fault-attribution spec](fault-attribution.md) §8). The outside check is the EVerest job (slice 6).

## 4. The run manifest and how attempts are graded

`playCharger` records one entry per behaviour it plays:

| Field | Meaning |
|---|---|
| `chargerId`, `version` | The charger, and the OCPP version it speaks |
| `evseId` | The EVSE the driver used |
| `behavior` | Which behaviour was played |
| `from`, `to` | When it began and ended, in simulation time (ISO 8601, UTC) |
| `token` | The token the driver presented, raw, or null: what a simulated payment provider holds money against |
| `energyWh` | How far the charger's meter advanced during the behaviour: what a provider prices |

**The join.** An attempt belongs to an entry when:
- it is on the same charger;
- it starts inside [`from`, `to`];
- it is on the same EVSE, or on EVSE 0. A card refused before any plug-in never binds to a
  connector, so `charging-sessions` counts it for the station.

A charger plays one behaviour at a time, so spans on one charger never overlap. Attempts and the
behaviour's expected attempts pair up in time order. Each expected attempt is then one of:
- **matched**: same status, failure reason and first-attempt flag;
- **wrong**: observed, but something differs;
- **missing**: nothing observed for it.

An observed attempt with no expectation is **unexpected**.

**The first-attempt flag follows the metric spec.** Every behaviour is a new driver, but
`first-attempt/v1` is station-wide: an attempt that starts within 10 minutes after a failed attempt
at the same station was *decided* is a retry, whoever makes it ([metric spec](metric-ftcsr.md) §5, a
known bias). The simulator doesn't know when the pipeline decides; it knows that a failed attempt is
decided inside its behaviour's span, and that a behaviour's first attempt starts at its `from`.
Against the last failing behaviour on the same charger, a new driver is expected:
- as a retry if even that behaviour's start is within 10 minutes of the driver's `from`;
- as a first attempt if even its end is more than 10 minutes before;
- with either flag otherwise: the window's edge falls inside that behaviour, so both are right.

Retries expected this way are counted on their own line (`retryBias`), and so are the flags
accepted either way (`retryUnsure`). Neither is ever needed to explain a mismatch, and none of the
three scenarios has an unsure case.

**Truth rows.** Each expected failed attempt becomes a row with the pipeline's `attemptId` (null if
missing), the true domain, the expected answer and the MREC code. Slice 5 grades `failures.v1`
against these rows by `attemptId`.

## 5. The no-peeking rule

`.dependency-cruiser.cjs`, rule `no-peeking-at-ground-truth`: nothing may import
`scenarios/src/ground-truth/` except the verifier's own files, `scenarios/src/cli/accuracy.ts`,
`scenarios/src/cli/real-charger.ts` (the real charger stack's driver, which grades its own runs: ADR
0024), `scenarios/src/cli/verify.ts` (which grades a live run's payment findings against the
provider's ledger, for information) and `scenarios/test/`. That covers every module, app and package, and the rest of `scenarios`,
including the offline pipeline. Checked by planting three forbidden imports (in a module's domain,
in the offline pipeline and in the API app): `pnpm arch` failed on all three.

Two more guards:
- `playOffline` returns the manifest, and the payment provider's ledger, to its caller and never
  pushes either into the pipeline. The webhooks carry neither the fault nor the raw token. In a live
  run the seed publishes only the webhooks, and the manifest records where each one went, never the
  ledger; `verify` plans the ledger again from the scenario.
- The tokens that steer the reference CSMS (`BLOCKED-…`, `NORESP-…`) reach other contexts only
  hashed by ingestion.

## 6. Scenarios and measured results

**`mixed-faults`** ([catalogue](../../scenarios/src/catalog.ts), seed 20) is the scenario attribution
is graded on (design doc 0002 §7, criterion 4). Its mix was fixed before any attribution existed:
- every labelled fault;
- 40 chargers over 14 days, half on each protocol version;
- twins rare enough that about 5% of failed attempts must be Unknown.

The **Unknown floor** is the share of failed attempts whose only correct answer is Unknown. A correct
attribution can't answer Unknown less often than that. The 10% target leaves 4.8 points for evidence
the rules can't use.

**`power-limited`** (seed 7, 20 chargers over 14 days) tests the power signals. Half its chargers
run off a simulated on-site battery that a small grid connection refills, and on half the days a
queue of 3 to 7 drivers arrives 1 to 2 minutes apart ([power-signals spec](power-signals.md) §7).
A driver who comes to charge while the battery is refusing plays `siteDepleted` instead. Which
chargers have a battery is in the fleet plan (`ChargerPlan.battery`), which only the verifier reads.

Run with `make accuracy` (mixed-faults) or `make accuracy SCENARIO=baseline`:

| Simulated, offline | Behaviours | Attempts expected · counted | Matched | Failed: Vehicle · Charger · Power · Service | Unknown floor |
|---|---|---|---|---|---|
| `baseline`, seed 42 | 3,598 | 3,656 · 3,656 | 3,656 (100%) | 331 · 114 · 0 · 533 | 28.2% of 978 |
| `mixed-faults`, seed 20 | 3,542 | 3,598 · 3,598 | 3,598 (100%) | 248 · 492 · 334 · 401 | 5.2% of 1,475 |
| `power-limited`, seed 7 | 2,389 | 2,389 · 2,389 | 2,389 (100%), 36 of them new drivers counted as retries (§4) | 155 · 135 · 147 · 106 | 17.9% of 543 |

**Power signals.** The accuracy CLI also grades charger-health's supply verdicts against the
batteries: every driver a drained battery turned away should be `Exhausted`, and no charger without
a battery may be `Depleting` or `Exhausted` (the CLI fails if one is). On `power-limited` all 74
turned-away drivers are `Exhausted`; in all three scenarios no grid-only charger shows a pattern.
The full table is in the power-signals spec §8.

**NEVI exclusions.** The CLI grades every exclusion the `us-nevi-680.116@v1` pack makes against the
manifest. An outage segment began during a fault when it started inside a failing intent the
simulator recorded (from the intent's start, up to but not including its end), at that charger, on
the intent's EVSE or station-wide. The end is open because the next thing can start at that instant:
a station fault right as a refused car's session ends began after the refusal, not during it. An
exclusion is right only when the faults its segment began during all have the side its category
names (Power for a utility interruption, Vehicle for a vehicle fault); the CLI fails on any wrong
one. It also reports how many outages a Power or Vehicle fault began, and how many of those were
excluded: on `mixed-faults` 519 of 519 and none wrong, on `power-limited` 105 of 105, on
`baseline` none to exclude. The full table is in the [nevi-uptime spec](nevi-uptime.md) §6.

**Who pays.** Every scenario's drivers pay through a simulated card-payment provider
([payment-assurance spec](payment-assurance.md) §9): the baseline carries it, and the other
scenarios start from the baseline. `payment-faults` is the baseline on a seed of its own (seed 11);
its figures were measured before the other scenarios carried payments, and are unchanged. 60% of
drivers with a token pay by card at the charger: the provider holds £50 when they tap, sometimes
raises it mid-charge, and after they leave captures 79p per kWh delivered and releases the rest.
Webhooks arrive up to 3 minutes late, and 10% are delivered twice. On some payments it gets one
thing wrong, recorded in its **ledger**, which only the verifier reads:

| Provider fault | Where it can happen | What it does | Expected finding and money |
|---|---|---|---|
| `doubleTap` | A charge that started | A second hold seconds after the first, never settled | `DoubleHold` on the second hold: release it |
| `chargedForNothing` | A failed attempt that delivered nothing (not a timeout) | Captures a fifth of the hold, releases the rest | `ChargedForFailedAttempt`: refund the capture |
| `overCapture` | A charge that delivered energy | Captures more than it authorised | `CaptureExceedsHold`: refund the excess |
| `neverReleased` | Any approved payment but a timeout, if the price leaves part of the hold | Captures the price, never releases the rest | `StaleHold`: release what is held |
| `paymentTimeout` | `authTimeout` | The card was approved but the charger never heard; nothing is settled | `StaleHold`: release the hold |

A finding is right only with the right kind, the right money and `Open`, matched to an attempt on
the hold's EVSE; a hold the provider settled right must have none. The CLI fails otherwise, or if
any fact arrived too late to count. Measured: 2,022 card holds, 6,327 webhooks; 228 faults injected
(`doubleTap` 60, `chargedForNothing` 36, `overCapture` 40, `neverReleased` 54,
`paymentTimeout` 38), all found; 0 of 1,794 holds settled right flagged; £773.00 to refund and
£7,417.08 to release, which the summary query serves to the penny. The attempts match too: 3,719 of
3,719. `scenarios/test/payments.test.ts` grades a 3-day run in CI, and replays it with every webhook
after every attempt and the other way round: the final answers are the same.

The same grading on every scenario (`make accuracy` prints it for each); each one's attempts and
failure answers are the same as before it carried payments (§8):

| Simulated, offline | Card holds · webhooks | Faults injected: `doubleTap` · `chargedForNothing` · `overCapture` · `neverReleased` · `paymentTimeout` | Found | Holds settled right, flagged | To refund · to release |
|---|---|---|---|---|---|
| `smoke`, seed 42 | 40 · 129 | 2 · 0 · 0 · 0 · 0 | 2 | 0 of 38 | £0.00 · £100.00 |
| `baseline`, seed 42 | 1,930 · 6,134 | 53 · 34 · 63 · 53 · 25 | 228 | 0 of 1,702 | £1,005.00 · £6,403.51 |
| `mixed-faults`, seed 20 | 2,077 · 6,587 | 56 · 36 · 54 · 53 · 26 | 225 | 0 of 1,852 | £938.00 · £6,639.87 |
| `power-limited`, seed 7 | 1,454 · 4,537 | 44 · 51 · 36 · 45 · 9 | 185 | 0 of 1,269 | £860.00 · £4,790.22 |
| `payment-faults`, seed 11 | 2,022 · 6,327 | 60 · 36 · 40 · 54 · 38 | 228 | 0 of 1,794 | £773.00 · £7,417.08 |

Every fault is found with the right kind, money and attempt, no finding names a reference the
provider never issued, and no fact arrives too late to count. The summary query serves each
scenario's money to the penny.

**Who pays, live.** The demo seed plans the provider's payments from the faithful simulation, then
publishes each charger's webhooks while it plays: before each message a charger sends, the webhooks
whose delivery time its clock has passed go to `payment-events.v1`, and the manifest records how
many messages the charger had sent first. A run compresses days into seconds, so publishing them
all at the end would leave them more than the 7-day retention behind their attempts, too late to
count. The seed fails if the charger plays different behaviours from the plan. `verify` replays the
stored evidence with each webhook at the position the manifest records, and holds the live findings
and summary to the replay's ([payment-assurance spec](payment-assurance.md) §8); the summary only
while the store holds no other station's payment findings. It then grades
the live findings against the ledger, for information, as it does attempts (§4): the live run
dates some messages by the receive clock, so its matches can differ from the faithful simulation.

**What the match measures.** M1's attempt inference, graded per intent at fleet scale: reported
outages, two EVSEs per charger, both protocol versions and reboots mid-session. It's a
measurement, not the configured mix played back. Attribution is graded in the
[fault-attribution spec](fault-attribution.md) §9: every failed attempt in both scenarios gets the
answer this spec expects.

The baseline wasn't built for attribution. Its M1 failure mix leans on plug-and-leave and early
stops, so no rule could place 28% of its failures. That's reported as it is.

## 7. OCPP values checked

The 2.0.1 enums were checked on 2026-12-23 against the OCA 2.0.1 JSON schemas, as published in an
open-source OCPP library's repository:
[TransactionEventRequest](https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v201/schemas/TransactionEventRequest.json),
[BootNotificationRequest](https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v201/schemas/BootNotificationRequest.json).
The OCA's own download is behind a form.
- `ReasonEnumType` (19 values) matched `V201Reason` exactly.
- `TriggerReasonEnumType` (21 values) and `BootReasonEnumType` (9 values) were added as
  `V201TriggerReason` and `V201BootReason`.

The 1.6 values were checked against the same repository's
[StopTransaction](https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v16/schemas/StopTransaction.json)
and [StatusNotification](https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v16/schemas/StatusNotification.json)
schemas. The stop reasons (11 values) and `ChargePointErrorCode` (16 values) match `V16StopReason`,
`V16ChargePointErrorCode` and the payload validator.

The simulator types its stop, trigger and boot reasons with these lists, so it can send only
listed values. Ingestion still accepts any string for 2.0.1 reasons, as before.

The trigger reasons the simulator gives its faults are plausible choices, not taken from a certified
charger: `AbnormalCondition` for faults and reboots, `ChargingStateChanged` for the car's stop.
`charger-events.v1` doesn't carry `triggerReason`. Neither attribution policy needs it
([fault-attribution spec](fault-attribution.md) §7), so it stays out until a rule does.

## 8. How this was checked

- **Tests:** the labels, the twins, the evidence table, the join cases, and a mixed-faults run end
  to end through the real bounded contexts. The `charging-sessions` example and property tests play
  every behaviour, new ones included, on both versions, under replay chaos.
- **Mutation check:** 16 mutations, all killed. Examples:
  - a twin drifts by one second;
  - overheat reports undervoltage (an undeclared twin);
  - power loss and crash boot alike;
  - a twin group forgotten; twins ignoring the version; power loss labelled Charger;
  - refused taps for the station not matched; the first-attempt flag not graded;
  - truth rows for succeeded attempts; extra attempts not counted;
  - the Unknown floor over decidable attempts only;
  - the manifest span starting late, or every charger recorded as 1.6;
  - in the pipeline: a reboot read as a fault, station faults ignored (the verifier catches both);
  - in the simulator: power loss without a reboot.
- **Existing scenarios are unchanged.** The baseline's 116,444 mirror records hash the same before
  and after slice 3. Slice 4c adds a `Power.Offered` reading to every simulated meter sample, so the
  frames change; the power decisions use their own random streams, so every existing scenario plays
  the same behaviours at the same times, and its attempts and answers are unchanged (§6). Slice 7c
  gives every scenario card payments: the provider draws from random streams of its own and adds
  only payment facts, so the frames are unchanged too, and the accuracy output of all five scenarios
  is the same before and after, apart from the new who-pays table.

## 9. Changing it

- **A new fault:** add its behaviour (frames only), its expected attempts, its label and its
  evidence row. The twin tests then say whether it has a twin.
- **Changing a label or a twin group** is v2 of this spec, recorded with the reason. Results graded
  under v1 stay v1.
