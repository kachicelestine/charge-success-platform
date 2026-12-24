# Metric spec: first-time charge success rate (FTCSR)

- Status: **v1, in force** · 2026-12-22
- Policies: `success-policy/v1`, `first-attempt/v1`, activity windows v1
- Code: [`modules/charging-sessions/src/domain/policies.ts`](../../modules/charging-sessions/src/domain/policies.ts) (the numbers), [`attempt.ts`](../../modules/charging-sessions/src/domain/attempt.ts) (the success test), [`station-activity.ts`](../../modules/charging-sessions/src/domain/station-activity.ts) (attempt inference), [`metrics.ts`](../../modules/charging-sessions/src/domain/metrics.ts) (the formulas)
- Owner: `charging-sessions` (core domain)

This document is the contract for what the dashboard, the API and the case study mean by "success". Code
that disagrees with it is a bug. Changing a rule means a new policy version and a new revision of this
document: every decided attempt records the `policyVersion` that decided it, so history is never
silently rewritten.

## 1. Why this metric

Reported uptime asks "was the charger online and not faulted?". Drivers ask "did I get charge the first
time I tried?". Industry data puts the gap at roughly 99% against 71% (ChargerHelp 2025). FTCSR measures the
driver's side, from the same OCPP traffic, so the two figures can be shown next to each other.

## 2. Definitions

| Term | Definition |
|---|---|
| **Attempt** | A driver's intent to charge at a station, whether or not an OCPP transaction ever starts. |
| **Decided attempt** | An attempt with a terminal outcome, `Succeeded` or `Failed`, plus a failure reason. Terminal outcomes never change. |
| **Open attempt** | Not yet decided. Open attempts are in no denominator. |
| **First attempt** | An attempt that is not a retry under the FirstAttemptPolicy (§5). The flag is set once, when the attempt opens. |
| **FTCSR** | `successful first attempts ÷ decided first attempts`, or *undefined* when there are no decided first attempts. Never 0 by default. |
| **Attempt success rate** | `successful attempts ÷ decided attempts`, retries included. Reported next to FTCSR, never in place of it. |

Times are on the **charger's clock** (event time) as normalised by `ocpp-ingestion`. An attempt belongs
to the UTC day of its `startedAt`. API ranges are `[from, to)`: `to` is exclusive.

## 3. What opens an attempt

An attempt opens on the first sign of driver intent at a free connector:

| Trigger | OCPP evidence (1.6 / 2.0.1) |
|---|---|
| `PlugIn` | Connector goes `Occupied` (1.6 `Preparing`, `Charging`, `SuspendedEV/EVSE`, `Finishing`) from not occupied, with no attempt or session on it. |
| `Authorize` | An authorization result (Authorize response, or the idTagInfo of a transaction message), before any connector is engaged. |
| `RemoteStart` | An app start (1.6 `RemoteStartTransaction`, 2.0.1 `RequestStartTransaction`) and the charger's answer. |
| `TransactionStart` | A transaction that starts with no attempt open on its connector. |

**Binding (one intent, one attempt).** Drivers tap then plug, or plug then tap.

- A tap or app start that names no connector opens an *unbound* attempt for the station.
- A plug-in within the **bind window (3 min)** binds to it: still one attempt, trigger `Authorize`.
- An unbound attempt that no connector claims within the bind window fails as `NoTransaction`, dated at the end of the window.

**Absorption (no double count of a rejected driver).** A plug-in within the bind window of a *rejected*
tap is the same driver. That attempt already failed as `AuthorizationRejected`, so the plug-in is
absorbed and opens nothing. The connector stays absorbed until it becomes `Available` again or a
transaction starts on it.

## 4. When an attempt succeeds: `success-policy/v1`

An attempt **succeeds** when all three hold:

| Rule | v1 value |
|---|---|
| Energy delivered to the vehicle | **≥ 200 Wh** |
| Energy flowing for | **≥ 2 min** (first to last sample showing delivery) |
| Delivery observed within the decision window | **≤ 15 min** after the attempt started |

The 2-minute floor follows prior art: a 2022 Bay Area reliability study counted a charger as working if it
delivered charge for more than 2 minutes. The 200 Wh floor stops a charger that briefly reports `Charging`
without moving energy from counting as a success. "Energy flowing" means the meter register rose or
reported power was above zero.

An attempt succeeds at the first observation that meets the policy. It fails at the first decisive fact
against it:

| Failure reason | Decided when |
|---|---|
| `AuthorizationRejected` | The CSMS rejects the token (any status other than `Accepted`). |
| `RemoteStartRejected` | The charger rejects an app start. |
| `AuthorizationTimeout` | The Authorize CALL got no response within the ingestion call time-out (60 s of charger-clock time). |
| `AuthorizationError` | The Authorize CALL was answered with a CALLERROR. |
| `NoTransaction` | The connector returned to `Available` with no transaction, or an unbound tap was never claimed. |
| `ConnectorFaulted` | The connector, or the whole station (EVSE 0), reported `Faulted` or `Unavailable`. |
| `StoppedBeforeThreshold` | The transaction ended with some energy but below the policy. |
| `NoEnergyDelivered` | The transaction ended, or the window expired, with 0 Wh. |
| `DecisionWindowExpired` | 15 min passed without success or a decisive failure. |
| `StationRebooted` | The station booted while the attempt was open. |

These reasons are coarse outcomes owned by this context. Root cause (the MREC code and evidence) is the
`diagnostics` context's job (M2).

## 5. Which attempts are first: `first-attempt/v1`

An attempt is a **retry** if a *failed* attempt on the **same station** was decided within the **10
minutes** before it started. Otherwise it is a first attempt.

The rule is station-wide, not per connector, because a driver who fails usually moves to the next
connector.

**Known bias, accepted in v1:** a different driver who arrives within 10 minutes of someone else's failure
is counted as a retry. FTCSR then excludes that driver's attempt, so the bias inflates FTCSR slightly at
busy, failing sites. Token-aware matching (same hashed token = same driver) is the candidate for v2. It
needs care, because many failures happen before any token is read.

Measured on the simulated `power-limited` scenario (queues at drained battery sites): 36 of its 2,389
attempts are new drivers counted as retries. The verifier expects them as retries and counts them
separately ([ground-truth spec](ground-truth.md) §4).

## 6. Formulas

```
FTCSR                = firstSucceeded / (firstSucceeded + firstFailed)      undefined if the denominator is 0
Attempt success rate = succeeded / (succeeded + failed)                     undefined if the denominator is 0
```

The formulas are pure functions in `metrics.ts`. The Postgres read model computes the same counts with
`FILTER` clauses. A contract test runs one generated fleet through both and requires identical results
([`charging-store.contract.ts`](../../modules/charging-sessions/test/adapters/charging-store.contract.ts)).

## 7. Evidence

Every attempt stores the charger-event sequence numbers that justify its outcome (up to 64). Those resolve
to the normalised events and to the raw OCPP frames kept in `ingestion.frames`. The per-charger API
returns them (`GET /v1/chargers/{id}/attempts`).

## 8. Guarantees, and the tests that prove them

| Guarantee | Proof |
|---|---|
| Exactly one attempt per driver intent, with the expected outcome, under replay and duplication chaos | `station-activity.properties.test.ts` › *counts exactly one attempt per driver intent…* |
| Each scripted driver behaviour yields its expected attempts, over both OCPP 1.6 and 2.0.1 | `station-activity.test.ts` › one case per behaviour in `@csp/testing` `EXPECTED` |
| FTCSR ∈ [0, 1]; the same input gives identical output | `station-activity.properties.test.ts` › *FTCSR stays within [0, 1]…* |
| Session energy never decreases | `station-activity.properties.test.ts` › *session energy never decreases…* |
| Re-applying events changes nothing (idempotence) | `station-activity.test.ts` › *is idempotent…* |
| SQL read model = pure formulas | `charging-store.contract.ts`, against in-memory and Postgres |
| Events don't depend on the charger-vs-gateway clock offset | `frame-stream.properties.test.ts` › *events do not depend on the offset…* |

## 9. Live vs offline

The same scenario and seed can run two ways:

- **Offline:** `make demo-offline` runs virtual chargers in-process. The receive clock *is* the simulation clock.
- **Live:** `make demo` sends the same chargers through the gateway, Kafka, the pipeline and Postgres. The gateway stamps wall-clock receive times while payload timestamps follow the simulation clock, so a fortnight replays in minutes.

`make demo` runs the live path and then `scenarios/src/cli/verify.ts`, which checks three things:

| Check | Question | Gate |
|---|---|---|
| 1. Completeness | Did every CALL each charger sent reach the evidence store exactly once? Is every gateway connection gap-free from seq 0, opened and closed, with no buffer gaps? | **fails the run** |
| 2. Equivalence | Does replaying that evidence (with the gateway's receive times) through the in-memory domain give exactly what the live API serves? Every headline figure, and every attempt field by field, evidence included. | **fails the run** |
| 3. Fidelity | How far is the compressed live run from the faithful simulation? | reported, explained |

**Why fidelity is not a gate.** A live run replays days in seconds. Payload timestamps follow the
simulation, but the gateway's receive clock follows the wall. Messages that carry no charger timestamp
(`Authorize` is the important one: it has no timestamp in OCPP 1.6 or 2.0.1) are dated `receivedAt − skew`, i.e. just after the
charger's previous timestamp. In a compressed replay that is the previous *message*, not the true
moment: a tap at 09:09 is dated 09:00 when the last timestamped message was the 09:00 meter reading.
The plug-in 40 s after the tap then falls outside the 3-minute bind window, so the tap fails as
`NoTransaction` and the plug-in opens a second attempt. Nothing on the wire says nine simulated minutes
passed, so no estimator can recover it.

With real chargers both clocks advance together, and the same rule dates the tap correctly to within
network latency. The effect is an artefact of compression. Equivalence (check 2) is the real question:
given the same input, does the distributed system compute exactly what the domain computes?

**Measured (2026-12-22, `smoke`, seed 42, 6 chargers, laptop tier):**

| | Faithful simulation | Live (gateway → WAL → Kafka → pipeline → Postgres → API) | Evidence replay |
|---|---|---|---|
| Records | — | 1,214 CALLs sent; 2,439 records stored, gap-free (one Authorize is deliberately never answered) | same 2,439 |
| Reported uptime | 97.23% | 97.23% | 97.23% |
| FTCSR | 74.29% | 68.92% | 68.92% |
| Attempts | 71 | 76 | 76, all identical field by field |

The five extra live attempts are all tap-first flows on OCPP 1.6 chargers, as explained above.

**Measured (2026-12-22, `baseline`, seed 42, 40 chargers, 14 simulated days in 216 s, laptop tier):**

| | Faithful simulation | Live | Evidence replay |
|---|---|---|---|
| Records | — | 58,267 CALLs sent; 116,484 records stored, gap-free, no duplicates | same 116,484 |
| Reported uptime | 99.32% | 99.32% | 99.32% |
| FTCSR | 72.82% | 66.18% | 66.18% |
| Attempt success | 73.25% | 66.06% | 66.06% |
| Attempts | 3,656 (= driver intents) | 4,054 | 4,054, all identical field by field |

The same artefact accounts for all 398 extra live attempts, on both protocol versions:

- 285 tap-first flows split in two: a `NoTransaction` failure, then a separate plug-in success (139 on
  OCPP 1.6 chargers, 146 on 2.0.1);
- 113 more plug-ins failing as `NoTransaction`, consistent with plug-ins after a rejected tap no longer
  being absorbed.

That is why headline figures come from the faithful simulation, while the live run proves the
distributed system computes exactly what the domain computes.

**Defects this comparison found (fixed, with regression tests).** The first live run disagreed far more:
106 attempts, FTCSR 25%, uptime "n/a". Two `ocpp-ingestion` bugs caused it. Neither was specific to
simulation:

1. Events received before a charger's first timestamp were dated by the receive clock, and the call
   time-out compared calls against the running maximum of all event times. One charger whose clock
   differed from the gateway's (in the field: a reset RTC) pushed that maximum into the "future", and
   every later call then timed out on arrival. Fix: one timeline per charger (events wait, bounded, for
   the first timestamp), and time-outs use the current charger-clock estimate. A property test now
   proves that shifting every receive time by a constant changes no event.
2. Calls that ingestion didn't interpret (StatusNotification, MeterValues, Heartbeat, BootNotification)
   were not tracked, so each of their replies was reported as an `UncorrelatedResponse` anomaly. That
   would have buried the real data-quality signal. Fix: every CALL is tracked until its reply or
   time-out.

A third defect surfaced at scale, in the verifier and the gateway rather than the domain:

3. The baseline run first failed equivalence. On two chargers, 198 attempts had evidence that
   differed by one or two charger-event numbers, though every outcome matched. The gateway's wall
   clock had stepped back 13 ms between two frames (Docker Desktop's VM time sync; NTP can do the
   same), so seq 59 was stamped before seq 58. The live pipeline reads in Kafka order and was right.
   The replay sorted evidence by receive time, saw seq 59 first, and invented a mirror gap. Two
   fixes, each with a property test:
   - the replay orders each connection by `seq`, the gateway's authoritative order, and uses receive
     time only to interleave a charger's connections (`mirrorOrder`);
   - the gateway never stamps a record earlier than its predecessor on the same connection.

## 10. Change log

| Version | Date | Change |
|---|---|---|
| v1 | 2026-12-22 | First version. |
