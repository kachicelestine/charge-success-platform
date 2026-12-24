# Event Storming

The record of how the model was discovered: big picture, then process level, then design level.

**How it was run, honestly.** This was a solo storming, not a workshop with operators. The inputs
were:
- the OCPP 1.6 and 2.0.1 specifications;
- the ChargeX Minimum Required Error Codes;
- 23 CFR 680.116 (NEVI uptime);
- public reliability reports (ChargerHelp 2025 and 2026, J.D. Power 2026, NBER w33342).

Every hot spot below was then tested against generated traces. Where the first model was wrong,
the fix is listed. Sticky-note colours follow the usual convention, written as tags: **[event]**,
**[command]**, **[policy]**, **[aggregate]**, **[read model]**, **[external]** and **[hot spot]**.

## 1. Big picture: one driver, one connector

The timeline a driver lives through, left to right. Pivotal events are in bold. They mark where
the meaning of everything after them changes.

```
Driver arrives ─▶ [event] Cable plugged in ─▶ [event] Driver identified ─▶ [event] Authorization resolved
                  (Preparing / EVConnected)    (card tap, app, plug & charge)  (Accepted | Rejected | timed out)
   ─▶ **[event] Transaction started** ─▶ [event] Energy metered (repeatedly) ─▶ [event] Charging state changed
   ─▶ **[event] Transaction ended** ─▶ [event] Cable unplugged ─▶ Driver leaves  (happy or not)

Failure branches observed in the evidence:
   plugged in ─▶ authorization rejected ─▶ unplugged              (no transaction ever exists)
   plugged in ─▶ CSMS never answers Authorize ─▶ driver gives up   (AuthorizationTimeout)
   transaction started ─▶ connector faulted ─▶ ended with 0 Wh
   transaction started ─▶ stopped after 40 seconds                 (below the success threshold)
   charger rebooted mid-session                                     (StationRebooted)
   driver retries at the same station within minutes               (the second try is not a first attempt)
```

**[hot spot] "A transaction is not an attempt."** Many failures never create an OCPP transaction.
Counting transactions hides exactly the failures drivers complain about. This is the founding
decision: the core concept is an **attempt**, a driver's intent to charge, opened by the first
sign of that intent.

**[hot spot] "Up" is what the charger says; "succeeded" is what the driver got.** Uptime and
success are measured by different contexts, from the same events, and shown side by side. They are
never blended into one number.

## 2. Process level

### Ingestion (anti-corruption layer)

| Trigger | Command | Aggregate | Events | Policy / note |
|---|---|---|---|---|
| [external] gateway mirrors a frame | `AcceptFrame` | [aggregate] `FrameStream` (per charger) | `ChargerEventNormalised` (published as `charger-events.v1`), `DuplicateFrameDropped`, `SequenceGapDetected`, `MirrorGapDetected` | Dedupe on `(connection, seq)` and `(msgId, direction)`. Correlate replies with calls. Learn the charger clock. |
| a CALL got no reply in time | (time passes on the charger clock) | `FrameStream` | `OcppCallTimedOut` | [policy] time-outs run on the **charger** clock, from the moment the call was sent |
| a CALLERROR arrives | — | `FrameStream` | `OcppCallFailed` | — |

**[hot spot] Charger clocks lie, and some messages carry no time at all.**
- `Authorize` carries no time in either OCPP 1.6 or 2.0.1, and a 1.6 `StatusNotification` timestamp is optional.
- Real-time clocks drift or start at 1970 after a power loss.

Resolution: one timeline per charger (FrameStream invariant 6).
1. Events are held, bounded, until the charger's first timestamp reveals its offset from the
   receive clock.
2. Everything is then dated on the charger clock.
3. A property test proves the output doesn't change when that offset moves by ±10 years.

**[hot spot] Untracked replies looked like anomalies.** The first live run flagged a stream of
"uncorrelated responses". They were replies to calls the translator had no reason to remember.
Resolution: every CALL is tracked (invariant 7). A reply is "uncorrelated" only when its call was
never mirrored.

### Charging sessions (core)

| Trigger | Command | Aggregate | Events | Policy |
|---|---|---|---|---|
| `charger-events.v1` batch | `ApplyChargerEvent` | [aggregate] `StationActivity` | `AttemptStarted` | [policy] **FirstAttemptPolicy v1**: an attempt is a retry if a failed attempt was decided at the same station in the previous 10 minutes |
| plug-in after a tap, or a transaction starts | `ApplyChargerEvent` | `StationActivity` | `SessionStarted` | [policy] binding: a tap or app start that names no connector opens an unbound attempt; a plug-in within 3 minutes binds to it (one intent, one attempt). A plug-in after a *rejected* tap is absorbed: same driver, already counted |
| energy and time reach the threshold | `ApplyChargerEvent` | `StationActivity` | `AttemptSucceeded` | [policy] **SuccessPolicy v1**: ≥ 200 Wh **and** ≥ 2 min of charging within 15 min of the attempt start |
| rejection, fault, early stop, no energy, window passed, reboot | `ApplyChargerEvent` | `StationActivity` | `AttemptFailed` (reason from a closed list) | the outcome is decided once and never changes |
| transaction ended | `ApplyChargerEvent` | `StationActivity` | `SessionEnded` | delivered energy never decreases |
| — | — | — | — | [read model] `charging.attempts` projection → FTCSR, attempt success, failure reasons, per charger and per day |

**[hot spot] Which attempt is "first"?** A driver who is rejected and retries is one bad experience,
not two. Counting both inflates failure; counting neither hides it. FirstAttemptPolicy v1 is
deliberately simple and versioned. Its known bias is written down in
[the metric spec](../specs/metric-ftcsr.md).

**[hot spot] Attempts and sessions influence each other across connectors.** A station-level fault
or reboot ends every connector's attempt at once. That is why the aggregate is the station, not
the connector (ADR 0008).

### Charger health (core)

| Trigger | Command | Aggregate | Events | Policy |
|---|---|---|---|---|
| status, connection, boot, heartbeat events | `ApplyHealthEvent` | [aggregate] `StationHealth` (ports inside) | port state changed (`Up`, `Down`, `Offline`, `Unknown`) | [policy] NEVI port uptime: minutes up ÷ minutes in the period; EVSE 0 faults take every port down |
| — | — | — | — | [read model] per-port, per-UTC-day uptime → fleet uptime |

### diagnostics: who failed (process level, M2 slices 4 and 4d)

| Trigger | Command | Aggregate | Events | Policy |
|---|---|---|---|---|
| charger events (statuses, problems, boots, transactions, charging states, accepted commands) | `Diagnose` (fact) | [aggregate] `StationDiagnosis` (failure cases inside, ADR 0020) | `FailureReclassified` when a late fact changes an answer | [policy] the attempt window: its EVSE until it is available again, its transactions until two minutes after the decision |
| `AttemptFailed` on `attempts.v1` | `Diagnose` (attempt) | `StationDiagnosis` | `FailureClassified` once charger time passes the decision plus two minutes and, when its transaction ended, that session's supply verdict is in or 10 more minutes of charger time have passed; a flush decides at once | [policy] `attribution/v2`: first matching rule; Unknown with a reason when nothing names one side (ADR 0012); the pattern rule `power.supply-exhausted` after codes, stop reasons and restarts, before the charger's own suspension (ADR 0022) |
| `SessionPowerSummarised` on `signals.v1` | `Diagnose` (supply) | `StationDiagnosis` | `FailureReclassified` when a verdict that came after the wait changes an answer, until charger time passes the 30-day hard cap beyond the case's start | [policy] a verdict is matched to its transaction end by that end's `seq`, never by arrival; the first verdict per end wins |
| the end of an offline run | `FlushAll` | every `StationDiagnosis` | `FailureClassified` for whatever is pending | — |
| — | — | — | — | [read model] latest revision per failure → counts by domain, rule and Unknown share |

Hot spot, resolved in the design: the attempt and its evidence arrive on two topics with no order
between them. Facts are kept behind the slower topic, so either may come first. Slice 4d adds a
third topic: a supply verdict is computed after its transaction ends, so a case waits for it, up
to 10 minutes of charger time. A verdict that comes after the wait is a late fact like any other,
and counts until charger time passes the 30-day hard cap beyond the case's start (ADR 0022).

### Not yet stormed in detail (M2–M4)

These have big-picture events only. Each gets a process-level session before its code:
- **charger-health (M2):** `StatusDiscrepancyDetected`, `PowerQualityClusterDetected`.
- **compliance:** `OutageRecorded`, `OutageExcluded`, needing a permitted category **and** evidence.
- **recovery:** `WorkOrderOpened`, `RemoteResetAttempted`, `TechnicianDispatched`,
  `WorkOrderResolved`, `RepeatVisitRecorded`.
- **charger-identity:** `ImpersonationSuspected`, `CertificateRotated`.

## 3. Design level: why these aggregates

| Aggregate | Boundary chosen | Rejected alternative | Why |
|---|---|---|---|
| `FrameStream` | one per charger | one per connection | Clock skew, pending calls and transaction context outlive a reconnect |
| `StationActivity` | one per station: attempts and sessions inside | one per attempt; one per connector | Station-wide faults and reboots decide several attempts atomically, and the retry policy looks across connectors (ADR 0008) |
| `StationHealth` | one per station: ports inside | one per port | An EVSE 0 status covers every port |

All three key on `chargerId`. That matches the Kafka partition key, so one consumer owns each
aggregate and optimistic concurrency only fences zombies; it never decides races (ADRs 0006, 0009).
The canvases are in [aggregates/](aggregates/).

## 4. Hot spots that are still open

| Hot spot | Current handling | Next step |
|---|---|---|
| Compressed-time replays mis-date `Authorize`, which has no timestamp in 1.6 or 2.0.1 | Reported as a fidelity note, not a verification failure (metric spec §9) | Real-time-paced runs in M5 load tests |
| The first-attempt window ignores which driver it is | Documented bias (FirstAttemptPolicy v1) | A v2 that uses the hashed token when one is present |
| An outage with no failed attempt under way can't be excluded, even after a power cut | Reported uptime stays unexcluded; the NEVI report (`us-nevi-680.116@v1`, ADR 0023) excludes only outages a direct Power or Vehicle answer explains, and counts the rest with a reason | Diagnose station outages on their own, from boot reasons |
