# Attribution spec: who failed

- Status: **v2, in force** · 2026-12-24. v1 (2026-12-23) is superseded: its rules are v2's without
  rule 11a. Revisions v1 decided keep `attribution/v1`; a later revision records the policy that
  decided it.
- Policy: `attribution/v2`
- Code: [`attribution-policy.ts`](../../modules/diagnostics/src/domain/attribution-policy.ts) (the
  rules), [`station-diagnosis.ts`](../../modules/diagnostics/src/domain/station-diagnosis.ts) (the
  window, classification timing, reclassification, retention, waiting for supply verdicts),
  [`mrec.ts`](../../modules/diagnostics/src/domain/mrec.ts) (fault codes),
  [`supply.ts`](../../modules/diagnostics/src/domain/supply.ts) (supply verdicts)
- Owner: `diagnostics` (core domain)
- Design: [design doc 0002](../design/0002-m2-why-charging-fails.md) §4.2 · decisions: ADR 0012
  (rules, not a model), ADR 0020 (the per-station aggregate), ADR 0022 (waiting for supply
  verdicts) · codes: [MREC mapping spec](mrec-mapping.md) · supply verdicts:
  [power-signals spec](power-signals.md)

This document is the contract for what "who failed" means in `failures.v1`, the API and the case
study. Code that disagrees with it is a bug. Changing a rule means a new policy version and a new
revision of this document: every failure case records the `policyVersion` that decided it.

## 1. The answer

Each failed attempt (an `AttemptFailed` on `attempts.v1`) gets one **failure case**:

| Field | Meaning |
|---|---|
| `domain` | `Vehicle`, `Charger`, `Power` or `Service`: who the failure belongs to. Or `Unknown` |
| `unknownReason` | Set exactly when `domain` is Unknown: why the evidence names no single side (§5) |
| `confidence` | `direct`: the attempt's own evidence names the cause. `pattern`: inferred across sessions, from charger-health's verdict on the station's supply (rule 11a). `none`: Unknown |
| `mrec` | A ChargeX MREC code, or none with the reason: `NoCodeForCause`, `CodeNotInMrec` or `NoFaultReported` |
| `rule` | The rule that decided, for example `power.stop-reason` |
| `nextAction` | What an operator should do next (§6) |
| `evidence` | The attempt's own charger-event seqs plus the facts the rule used. Never empty |
| `policyVersion`, `revision` | The policy that decided this revision: `attribution/v2`, or `attribution/v1` for a revision decided before v2 (a v1 case reclassified after it records `attribution/v2` on the new revision); 1, then one more per reclassification (§4) |

**Errors are not symmetric.** Blaming the car hides a broken charger, and blaming the charger sends
a wasted truck. The policy answers Unknown whenever its evidence doesn't name one side. It never
picks the more likely side. Its one pattern rule (11a) names a side from a verdict on the station's
own history, not from how likely that side is.

**Where the answer is read.** The query API serves the latest revision of each case:
`GET /v1/failures` lists cases newest first, for a range of attempt starts and optionally one charger
or one domain, and `GET /v1/fleet/attribution` counts them by domain and by rule, with the share
answered Unknown. The dashboard reads both. `verify` holds the list to a replay of the stored
evidence: every field of each case but its revision and evidence must match, while a different
revision or evidence is reported, not gated (§4). It holds the report to the replayed failures counted when the stack holds only that run's
chargers, and says so when it doesn't (§9).

## 2. The evidence an attempt sees (its window)

Facts are canonical charger events, in `diagnostics`' own words (`fact.ts`): statuses with their
fault and suspension detail, problems the charger reported, boots, transaction starts, charging
states, transaction ends and accepted operator commands.

An attempt's window starts at the attempt's start and holds:

| Facts | Until |
|---|---|
| Its own transactions' (a transaction started on its EVSE between the attempt's start and its decision) | Two minutes after the decision (`postDecisionMs`). A charger that loses power sends the stop reason after it restarts |
| Its EVSE's and the whole station's other facts | The first `Available` status on its EVSE at or after the decision, so the next driver's facts never leak in. At the latest, two minutes after the decision |

**Supply verdicts.** Each transaction that ended in the window brings charger-health's verdict on
its session's supply (`signals.v1`, [power-signals spec](power-signals.md)), matched by the seq of
the transaction end it judges. A verdict counts exactly when its transaction end counts, never by
when it arrived. A window cut by the retention reads no verdicts. A verdict this policy doesn't know
reads as `Unknown`.

An attempt on EVSE 0 (a card refused before any plug-in) sees only the station's facts. A decision
dated before its start (a charger clock that stepped back; `attempts.v1` doesn't order the two
times) is taken at the start, so the attempt still gets its case.

## 3. The rules, in order

The first rule that matches decides.

| # | When | Domain | `rule` | MREC | Next action |
|---|---|---|---|---|---|
| 1 | The card or remote start was refused (`AuthorizationRejected`, `RemoteStartRejected`) | Service | `service.authorization-refused` | none: `NoCodeForCause` | `CheckAuthorization` |
| 2 | Authorization went unanswered or errored (`AuthorizationTimeout`, `AuthorizationError`) | Service | `service.authorization-unanswered` | none: `NoCodeForCause` | `CheckAuthorization` |
| 3 | The window's facts were pruned before the attempt arrived | Unknown: `EvidenceExpired` | `unknown.evidence-expired` | none | `WatchForRepeats` |
| 4 | A transaction stopped with `PowerLoss` | Power | `power.stop-reason` | CX015 | `CheckSiteSupply` |
| 5 | A fault code that blames the power (`UnderVoltage`, `OverVoltage`, CX005, CX006, CX015) | Power | `power.fault-code` | the first such code | `CheckSiteSupply` |
| 6 | A transaction stopped with `PowerQuality` | Power | `power.stop-reason` | none: `NoCodeForCause` | `CheckSiteSupply` |
| 7 | The operator restarted or disabled the station: stop reason `HardReset`, `SoftReset` or `ImmediateReset`; boot reason `RemoteReset`, `ScheduledReset` or `FirmwareUpdate`; an accepted `Reset` or `ChangeAvailability` | Service | `service.operator-command` | none: `NoCodeForCause` | `ReviewOperatorCommand` |
| 8 | A fault code that blames the charger (for example `ConnectorLockFailure`, `HighTemperature`, `PowerSwitchFailure`) | Charger | `charger.fault-code` | the first such fault's code, or `CodeNotInMrec` | `RemoteResetThenTechnician` |
| 9 | A restart the charger caused (stop reason `Reboot`, boot reason `Watchdog`) | Charger | `charger.restart` | none: `NoCodeForCause` | `WatchForRepeats` |
| 9a | … but the station also booted with `PowerUp` | Unknown: `ConflictingEvidence` | `unknown.conflicting-evidence` | none | `WatchForRepeats` |
| 10 | A fault code the policy doesn't know | Unknown: `UnrecognisedFaultCode` | `unknown.fault-code` | none: `CodeNotInMrec` | `WatchForRepeats` |
| 10a | A known fault code that blames no single side (`GroundFailure`, `EmergencyStop`, `WeakSignal`…) | Unknown: `FaultCodeEitherSide` | `unknown.fault-code` | its code | `WatchForRepeats` |
| 11 | The charger held energy back (`SuspendedEVSE`) and the car also did (`SuspendedEV` or stop reason `StoppedByEV`) | Unknown: `ConflictingEvidence` | `unknown.conflicting-evidence` | none | `WatchForRepeats` |
| 11a | Nothing flowed (`NoEnergyDelivered`), a verdict on the attempt's own transaction says its supply was `Exhausted`, and nothing on the car's side explains it (no `SuspendedEV`, no `StoppedByEV`) | Power, confidence `pattern` | `power.supply-exhausted` | none: `NoCodeForCause` | `CheckSiteSupply` |
| 11b | The charger held energy back (`SuspendedEVSE`), nothing else | Charger | `charger.suspended-evse` | none: `NoFaultReported` | `RemoteReset` |
| 11c | The car stopped the transaction (`StoppedByEV`) | Vehicle | `vehicle.stopped-by-ev` | none: `NoCodeForCause` | `NoChargerAction` |
| 11d | The car held energy back (`SuspendedEV`) | Vehicle | `vehicle.suspended-ev` | none: `NoCodeForCause` | `NoChargerAction` |
| 12 | Nothing names a side | Unknown, with the reason the failure suggests (§5) | `unknown.no-cause` | none: `NoFaultReported` | `WatchForRepeats` |

A fault code is a 2.0.1 problem the charger reported (not cleared, and either the `Problem`
variable or a tech code), or a 1.6 status `errorCode` other than `NoError`. An MREC code in the
vendor or tech code wins over the OCPP code, because it is the more specific of the two. When
several faults match, the first the charger reported (lowest seq) names the code, even if it has
none: a later fault with a code is treated as a symptom of the first.

### Why this order

- **Authorization first.** Rules 1 and 2 come from the attempt's own failure reason, which
  `charging-sessions` decided from the CSMS's answer (or its silence). No charger fact can overturn
  it.
- **Evidence too old before any evidence rule.** An answer from a partial window would look
  certain and be wrong.
- **Power before everything else that reads facts.** A supply problem makes chargers and cars
  misbehave too. A charger that browns out may also report an internal error, but the cause is
  upstream.
- **Operator commands before charger faults.** A commanded reset stops the transaction with a
  reason that looks like a crash. The operator decided, so the failure is Service.
- **A restart with a `PowerUp` boot is a conflict.** `Reboot` blames the charger and `PowerUp`
  hints at a supply cut; v1 doesn't choose.
- **Fault codes before suspension.** A code is the charger's own diagnosis. Suspension says only
  who held energy back.
- **The pattern after codes, stop reasons and restarts, before the charger's suspension (11a).** A verdict on the
  station's history is weaker than a code or a stop reason, so those still decide. But a charger
  with nothing to offer holds energy back, so `SuspendedEVSE` is what a drained site looks like from
  the charger: the verdict explains it, and rule 11b no longer blames the charger for it. On OCPP 1.6
  nothing is reported at all, and the verdict is the only evidence.
  - Only `Exhausted` counts. A `Depleting` site still offered up to half its best, so a session
    that drew nothing there points at the car or the charger.
  - Only `NoEnergyDelivered`. A session that drew something and then stopped can be either side's.
  - No MREC code. MREC has none for a site with nothing left to offer, and CX015 (PowerLoss) is a
    cut supply, which this isn't: the charger stayed powered.

## 4. When a case is classified, and reclassification

- A case is classified once its window is complete: when the station's charger-event time passes
  its decision plus two minutes. A flush (the end of an offline run) classifies whatever is pending
  with the facts at hand.
- A late fact (for example an offline-queued stop reason) inside a classified case's window
  re-runs the rules. If the answer changes, the case gets a new revision and a
  `FailureReclassified` event with the previous domain, rule and revision. If the answer is the
  same, nothing is emitted. History is never overwritten.
- **Which facts count for a case** is decided by the charger-event stream alone. Each fact is held
  with the station's charger time when it arrived. It counts for a case if it arrived before
  charger time completed the case's window (on time), or while the whole window was still within
  the retention behind it (late, but the window is still held in full whichever topic is ahead).
  A fact later than that counts for no case, in every interleaving. Without this rule a fact more
  than 6 hours late reclassified a case only if the case hadn't been pruned yet, which depended on
  how far `attempts.v1` had got.
- A stop reason queued through a long outage still counts: charging-sessions decides the attempt
  at the reboot, and the queued stop reason follows the boot notification, before the window
  completes. Facts in a pending attempt's window are never pruned, so an attempt decided hours
  after it started keeps its start.
- The answer depends on which facts count, not on the order the topics arrived in. A property test
  plays the same station through random interleavings of `charger-events.v1` and `attempts.v1`,
  with late facts, some of them past the retention, and checks that the final answers agree. Under
  v2 a second property adds `signals.v1` as a third stream, with a random verdict on every
  transaction end.

**Waiting for the supply verdict (v2, ADR 0022).**
- Once its window is complete, an attempt whose window holds a transaction end waits for that end's
  verdict until charger time passes the window by 10 minutes (`supplyWaitMs`). Then it is decided
  with what is at hand, which is v1's answer. A flush decides at once.
- A case decided without a verdict lists the transaction ends it waits for. Each verdict's arrival
  re-runs the rules on it: a different answer appends a revision, the same answer emits nothing.
- A case still waiting keeps its window: it is never pruned until its verdicts arrive, up to the
  hard cap. Once charger time passes the cap beyond its start it stops waiting, and a verdict that
  comes later counts for nothing, whether or not its window has been pruned yet.
- A verdict can arrive before its transaction end, or before the attempt. It is held until the
  transaction end counts for a case, and pruned with the facts of that end's instant.
- In production a verdict arrives within the relay's latency, long before the wait runs out. The
  wait matters when charger-health is down: then a drained driver's case reads v1's answer first,
  and Power as revision 2 once the verdict comes.

**Retention.** Facts and classified cases are kept for 6 hours (`retentionMs`) behind the slower
of charger events and attempts, so a consumer catching up on one topic never prunes what the other
still needs. Supply verdicts don't move this horizon; a case waiting for one holds it instead (below).
A hard cap of 30 days (`maxRetentionMs`) behind the charger's own events applies when attempts stop
arriving or fall far behind. An attempt that arrives after its window was pruned is Unknown with
`EvidenceExpired` (rule 3), never guessed.

The cap is the input topics' retention, and a test holds it there. A consumer catching up (a fresh
deploy, a reset consumer group) can read charger events up to that far ahead of the attempts that
need them, because charging-sessions has to process the same events before it publishes the
attempts. The cap was first 7 days. Replaying a 14-day run with every attempt delivered after every
charger event showed what that costs: 227 of 978 baseline failures answered `EvidenceExpired`, for
evidence Kafka still held. With the cap at 30 days the answers match the normal run exactly, in both
scenarios, and a 10-day version of that replay is now a test. A case still waiting for a supply
verdict also holds its window back, up to the cap (§4).

**Live.** In the pipeline, one consumer group reads all three topics with the range assignor, so
one consumer owns a station on all of them (ADR 0020, ADR 0022). The pipeline checks at startup that
the three topics have the same partition count. `verify` replays the stored evidence through the same rules in memory and
compares each failure's answer with the live read model: domain, reason, confidence, MREC code,
rule, next action and policy version must match. The revision and the evidence list may differ,
because live delivery can interleave the topics differently and reclassify on the way; `verify`
reports those differences without failing on them. Diagnostics trails charging-sessions by one
topic, and a quiet read model is not proof it has caught up, so `verify` retries a difference every
3 s until it clears or three minutes from the start of its wait run out. A live run that falls
more than the hard cap behind on `attempts.v1` would prune evidence and answer `EvidenceExpired`
where the replay doesn't: that shows up as a mismatch, not a silent guess.

## 5. Unknown reasons

| Reason | When |
|---|---|
| `EitherSideCanStop` | The session stopped early (`StoppedBeforeThreshold`) and nothing says who stopped it: an unplug or a dropped link can be either side |
| `NoTransactionNoCause` | Plugged in, no transaction, nothing says why: a stalled car and a frozen screen look alike |
| `NoSuspensionDetail` | No energy flowed (`NoEnergyDelivered`) and nothing says who held it back: no suspended status or charging state |
| `FaultWithoutCode` | The connector faulted without a code |
| `RebootWithoutReason` | The station restarted and nothing says why |
| `UnrecognisedFaultCode` | A fault code the policy doesn't know |
| `FaultCodeEitherSide` | A known code that blames no single side |
| `ConflictingEvidence` | The evidence names two sides (rules 9a and 11) |
| `DecisionWindowExpired` | The attempt stayed open past the success policy's decision window |
| `EvidenceExpired` | The window's facts were pruned before the attempt arrived |
| `NoRuleMatched` | A failure reason v1 doesn't know |

## 6. Next actions

| Action | Meaning |
|---|---|
| `CheckAuthorization` | Check the authorization service, roaming partner or token list. Not the charger |
| `CheckSiteSupply` | Check the site's supply or power design. Not a truck roll to the charger |
| `RemoteReset` | Try a remote reset first |
| `RemoteResetThenTechnician` | Remote reset; if the fault repeats, send a technician with the fault code |
| `ReviewOperatorCommand` | An operator command caused it: review whether it was planned |
| `NoChargerAction` | The car's side. Nothing to fix on the charger; it may count towards an excluded outage |
| `WatchForRepeats` | No single cause. Act if it repeats |

`failures.v1` consumers must treat an action they don't know as `WatchForRepeats`. The list is
extensible.

## 7. What v2 doesn't do

- **One pattern rule, not all of them.** Every EVSE at a site failing in the same minute needs to
  know which stations share a site, which the platform doesn't yet ([power-signals
  spec](power-signals.md) §9). The supply verdict is per station too.
- **A falling charging profile reads as a drained site.** A CSMS that lowers a station's limit
  session after session produces the same falling offer, so charger-health judges it `Depleting`
  and then `Exhausted`, and rule 11a answers Power. Telling them apart needs the profile
  (power-signals spec §9).
- **The pattern needs its verdict.** If charger-health is down for more than 10 minutes, a drained
  driver's case reads v1's answer (Charger on 2.0.1, Unknown on 1.6) until the verdict comes and
  appends Power as revision 2, if it comes within the 30-day hard cap; later, it counts for
  nothing. A consumer acting on revision 1 in that window would act on v1's answer.
- **No meter values.** Voltage and power readings aren't read. The simulator's undervoltage is
  decided by its fault code, not by its 196 V reading.
- **No trigger reasons.** `charger-events.v1` doesn't carry 2.0.1 `triggerReason`. No v1 rule
  needs it: `EVCommunicationLost` can be either side, so it would answer Unknown anyway.
- **A `SuspendedEVSE` may not be the charger's fault.** A site power cap or a smart-charging limit
  from the CSMS also suspends at the charger. The policy can't see charging profiles, so unless the
  site was drained (rule 11a) it blames the charger (rule 11b) and recommends a remote reset. This is
  the rule most likely to be wrong on real chargers. Reading `SetChargingProfile` and site limits is
  future work; until then the rule stays `direct` only because the charger said it held energy
  back.
- **A `SuspendedEV` may not be the car's doing either.** EVerest, the charger software in the
  real-charger job (ADR 0024), reports the car as `SuspendedEV` when its own EVSE faults, next to
  `Faulted`. Its fault codes come first in the rule order, so its answers are right; but a charger
  that faults without sending a code would have the fault put on the car (rule 11d). Replaying the
  job's recorded trace without its `NotifyEvent` frames gives exactly that, for both of its faults.
  Whether a `Faulted` connector should outrank `SuspendedEV` is a question for the next policy
  version.
- **The CX001 domain is unverified.** The [MREC mapping spec](mrec-mapping.md) records the codes
  still to check against INL's published table.

## 8. Honesty: the simulator and the rules share an author

The simulator emits the stop reasons, states and codes these rules read, so accuracy on the
simulator checks consistency, not real-world accuracy. The guards
([ground-truth spec](ground-truth.md)):
- Labels live where the pipeline can't import them (`no-peeking-at-ground-truth`).
- Evidence twins make Unknown the only right answer for some faults, and a test proves the twins
  are identical on the wire.
- **No rule keys on incidental amounts.** v1 reads reasons, codes and states only: no energy, power,
  duration or time-of-day threshold. Twins share their amounts anyway, and a rule that used them
  would be a defect. v2 reads one amount, through charger-health's verdict: the power the charger
  offered. That is the supply being judged, not an incidental amount. The OCPP 1.6 twins (`noEnergy`
  and `powerModuleFailure`) offer the same power, so they stay twins, and the test that proves their
  frames identical still passes.
- The outside check is a real charger stack: EVerest behind the gateway and CitrineOS in front, in CI
  on every PR (ADR 0024). Its five scenarios get the answers fixed before measuring, and one recorded
  run is replayed by the unit tests.

## 9. Measured (simulated data, offline)

`make accuracy` (mixed-faults, seed 20) and `make accuracy SCENARIO=baseline` (seed 42), 40 chargers
over 14 days each, half on each protocol version; `power-limited` (seed 7), 20 chargers over 14
days, half of them behind a simulated on-site battery. The v1 row is
`node scenarios/src/cli/accuracy.ts power-limited --policy=attribution/v1`:

| | Failed attempts | Right answer | Precision, every domain | Recall: Vehicle · Charger · Power · Service | Unknown | Power blamed on the charger |
|---|---|---|---|---|---|---|
| `mixed-faults` | 1,475 | 1,475 (100%) | 100% | 84.3% · 92.3% · 100% · 100% | 5.2% (the twins' floor) | 0% |
| `baseline` | 978 | 978 (100%) | 100% | 16.6% · 100% · n/a · 100% | 28.2% (the twins' floor) | n/a |
| `power-limited` | 543 | 542 (99.8%) | Charger 99.0%, the others 100% | 59.4% · 74.1% · **100%** · 100% | 17.9% (the twins' floor) | **0%** |
| `power-limited` under v1 (before) | 543 | 468 (86.2%) | Charger 75.8%, the others 100% | 59.4% · 74.1% · 49.7% · 100% | 25.8% | 21.1% |

- **Targets** (design doc 0002 §7, criterion 4, set before measuring) are met on mixed-faults.
  Baseline's 28% Unknown is its evidence floor: its failure mix leans on plug-and-leave and early
  stops, whose twins no rule can place. The CLI reports targets there without enforcing them.
- **Recall below 100% is the twins**, in every scenario: every Vehicle and Charger failure answered
  Unknown is a twin.
- **What v2 changed on `power-limited`.** Its 74 drivers turned away by a drained on-site battery are
  truly Power. v1 blamed 31 of them on the charger (OCPP 2.0.1, `charger.suspended-evse`) and
  answered 43 Unknown (OCPP 1.6). v2 answers all 74 Power by `power.supply-exhausted`, and every one
  of its pattern answers is right: 74 of 74. The accuracy CLI fails on any pattern answer that names
  the wrong domain.
- **The one wrong answer** is a car failure read as Charger: a reported outage was due while that car
  was charging, so the simulator reports it the moment the session ends, inside the attempt's
  window. Both policies give it.
- **Nothing else moved.** `mixed-faults` and `baseline` give the same answer, revision and evidence
  for every failure under v1 and v2 (1,475 and 978, compared failure by failure): every verdict there
  is `Full`, so rule 11a never decides.
- **No reclassifications** in any run: the offline relay delivers each batch's facts, then its supply
  verdicts, before the attempts it decided, so no attempt waits, and the two-minute post-decision
  window covers the stop reason sent after a power-cut reboot. Delivered the other way round, every
  verdict after every attempt, each of `power-limited`'s pattern answers is a revision 2 and the final
  answers are the same (a test).
- **Live equals replay** (CI e2e, Kafka and Postgres, 14 days replayed in about 35 s): every
  failure's answer, revision and evidence, read through the query API, match the in-memory replay of
  the stored evidence, 1,376 failures in baseline and 23 in smoke, and the API's attribution report
  equals those failures counted. The live count differs from the offline 978 because a
  compressed run dates Authorize by the receive clock (metric spec §9): the extra failures are
  taps split from their plug-ins, and every extra answer is Unknown. Baseline is 49.0% Unknown live
  against 28.2% offline (674 against 276), with the other domains' counts the same (Vehicle 55,
  Charger 114, Service 533, Power 0); smoke is 43.5% against 27.8% (10 of 23 against 5 of 18).

## 10. How this was checked

**Mutation testing (slice 5a).** Stryker 10.2.0 mutates the whole domain: the policy, the
aggregate, the MREC tables, the attribution types and the facts, 945 mutants, each run against the
tests that cover it. CI runs it on every PR and fails below 80% (design doc 0002 §7, criterion 5).
A mutant counts as killed only when a test fails an assertion: the tests run without their per-test
timeout (`vitest.mutation.ts`), and Stryker's own timeout catches a mutant that loops.

| File | First run (laptop) | Now (CI) |
|---|---|---|
| `attribution-policy.ts` | 87.31% | 97.21% |
| `attribution.ts` | 51.06% | 100.00% |
| `fact.ts` | 75.00% | 93.75% |
| `mrec.ts` | 48.89% | 97.78% |
| `station-diagnosis.ts` | 77.40% | 89.98% |
| **All** | **76.72%** | **93.76%** (886 killed, 59 survived, none uncovered) |

CI's score moves between 93.76% and 93.97% from run to run. Two mutants of one guard in
`station-diagnosis.ts`, which only saves work (a late fact outside every window), either survive or
run into Stryker's timeout, depending on the runner's speed. The table shows the lower run.

- **The first run's survivors were gaps in the tests, not defects in the code:** every test added
  for them passed on the code as it was. They now pin:
  - the MREC and OCPP tables: a test reads §2 and §3 of the
    [mapping spec](mrec-mapping.md) and fails if the code's tables differ; look-alike vendor codes
    (`XCX003`, `CX0030`) fall back to the OCPP code;
  - the rule and evidence each Unknown names; operator boots and `ChangeAvailability` as Service;
    a failed attempt's evidence and dates; what makes a reclassification, field by field;
  - the window's edges: an `Available` exactly at the decision closes it, another status or another
    EVSE's `Available` doesn't; a station fact on EVSE 0 counts for any EVSE; an attempt on EVSE 0
    has no transaction of its own; a transaction started before the attempt is the last driver's;
    the start, the decision and the window's end are inclusive;
  - the instants of §4: a fact arriving as charger time completes the window is late, one arriving
    exactly the retention after the start still counts; a late fact that isn't evidence changes
    nothing;
  - one step classifies in decision order, then attempt ID, with gapless seqs;
  - pruning: in five-minute steps of charger time, never before charger time is known, keeping what
    sits exactly on the horizon; supply verdicts were never checked to be pruned, and now are;
  - the wait: a redelivered or lower supply seq changes nothing; a case still waits at the hard cap's
    own instant; an attempt with two transactions waits for both verdicts; one prune step clears one
    case's wait and keeps another's.
- **Later runs found three more things:**
  - `sameAnswer` ignoring the reason no MREC code applies survived, because the test that claimed
    to change that field alone also changed the code. It now changes it alone;
  - instant 0 is reachable: `Instant.parse` accepts whatever timestamp a charger sends, and
    ingestion clamps its clock estimate to 0. A spec now pins that a charger whose clock reads 1970
    moves the watermarks and the prune point like any other, which killed four null-check mutants;
  - the laptop scored 0.4 points higher than CI, and the difference was false kills: on two busy
    cores, the three-topic property test hit the usual 10 s per-test timeout under some equivalent
    mutants, and the failed test counted as a kill. That is why the tests now run without it.
- **The 59 survivors change nothing a test can see, short of a clock before 1970:**
  - guards that only save work: a `some` before a `filter`, a case copied unchanged, a late fact
    outside every window still sent through the rules that would drop it;
  - `>` against `>=` where both sides give the same value, as in taking a maximum;
  - conditions implied by another: only a status has an `availability`, only a status or a
    charging-state change a suspension, only an operator command a command; a null stop or boot
    reason never matches a list of strings, and a regular expression or a table lookup reads null as
    the string `"null"`, which no code matches; `evseOf` never returns EVSE 0;
  - a junk entry in an empty default list that no rule reads;
  - sorting a case's awaited ends: facts are held in seq order, so the ends are found sorted;
  - the tie-break's greater-than branch: V8's binary insertion, which it uses for batches this
    small, only asks whether a comparison is negative, so 1 and 0 place an attempt alike; and two
    attempts never share an ID;
  - three null checks that only an instant before 1970 can tell apart, because JavaScript compares
    `null` as 0. They are not strictly equivalent: such a timestamp parses.

**attribution/v2 (slice 4d).**
- 10 more policy examples and a property: v2 differs from v1 only where rule 11a decides, and uses
  only the facts and verdicts it was given. 11 more aggregate specs (the wait, the late verdict, the
  hold, the hard cap, a verdict before its transaction end) and the three-stream property.
- **Mutations by hand**, each killed by at least one test: no re-run when a verdict arrives; no hold
  on a waiting case; no release of the hold at the hard cap; no wait at all.
- **Code review** found two defects, each fixed with a test that fails when the fix is reverted:
  - a verdict past the hard cap could still append a revision, because a wait ended only when a
    prune step ran, at most every five minutes. Whether a case still waits is now decided by charger
    time;
  - the signals consumer held verdicts to the values the contract lists today, so a verdict
    charger-health adds later would have been refused instead of read as `Unknown`. The contract
    marks that list extensible; the consumer now reads it as a tolerant reader.
- **The properties were checked by mutation too, and that found a defect in the test suite.**
  fast-check 5's `assert` returns a promise, and 26 property tests across the repo didn't await it.
  A failing property surfaced only as an unhandled error after its test had passed. Vitest still
  exits non-zero on one, so CI would not have gone green, but the failure named no test. Every
  property now awaits its assertion, and the two mutations above fail the three-stream property by
  name.

**attribution/v1 (slice 4).**

- 43 policy examples (each rule, each precedence edge, the order of facts not mattering), 19
  aggregate specs and properties, use-case and adapter tests, and the mixed-faults run end to end
  through the real bounded contexts, graded against the hidden labels.
- **Mutation check by hand** (before Stryker, above): 39 mutations of the policy, the aggregate
  and the MREC table. The first pass killed 30. Six survivors were real gaps and got a test each:
  - a commanded `HardReset` stop;
  - which of several faults names the code;
  - an `Available` before the decision closing the window early;
  - a transaction's stop reason after the window;
  - an attempt repeated under a new seq after it was classified;
  - an attempt that started before the prune horizon but was decided after it.

  All six are now killed. The other three are equivalent: they change only performance or a tie
  that can't occur. One more gap, a 2.0.1 problem without a tech code, was found by reading the
  inbound mapper and got a test. The 7-day hard cap was found by the lagged replay in §4.
- **Code review** found seven more defects, each fixed with a test that fails when the fix is
  reverted (eight reverts, all killed):
  - a later fault's MREC code was chosen over the first fault's;
  - a fault code named like an inherited property (`toString`) matched the table;
  - the next driver's transaction, started inside the post-decision window, counted for the
    attempt before;
  - a decision dated before its start was dropped instead of answered;
  - two overlapping in-memory transactions could both pass the version check;
  - facts more than 6 hours late counted depending on how the topics interleaved (§4);
  - the accuracy targets were checked on rounded ratios.

  The outage test written for the sixth found one more: an attempt decided hours after it started
  pruned its own start. Pending windows are now never pruned.
- **After the fixes** the 39 mutations were run again: 37 killed, and the same two equivalent ones
  survive. Two lines the fixes rewrote were mutated in their new form.
