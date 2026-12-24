# Metric spec: reported port uptime (NEVI formula)

- Status: **v2, in force** · 2026-12-24. v1 (2026-12-22) had no exclusions; v2 adds them (§4–§7, ADR 0023).
- Code: [`modules/charger-health/src/domain/uptime.ts`](../../modules/charger-health/src/domain/uptime.ts) (formula), [`station-health.ts`](../../modules/charger-health/src/domain/station-health.ts) (time accrual), [`outage-segment.ts`](../../modules/charger-health/src/domain/outage-segment.ts) (outage segments), [`modules/compliance/src/domain/nevi-uptime.ts`](../../modules/compliance/src/domain/nevi-uptime.ts) (the exclusion pack)
- Owners: `charger-health` measures time and outages; `compliance` decides exclusions
- Regulation: 23 CFR 680.116(b), checked 2026-12-22

"Uptime" means this formula and nothing else (glossary). It is what an operator reports. The product
shows it next to FTCSR ([metric-ftcsr.md](metric-ftcsr.md)) to expose the gap between the two.

## 1. The regulation

Each port must average **above 97%** uptime per year:

```
µ = ((525,600 − (T_outage − T_excluded)) / 525,600) × 100
```

- `525,600` is the minutes in a year.
- `T_outage` is the minutes the port was not operational.
- `T_excluded` is outage minutes in a permitted category: utility interruption, vehicle fault, scheduled maintenance, vandalism, natural disaster, hours outside operation. It counts only if the operator can show the port would otherwise have worked.

A port is "up" when its hardware and software are online and it can dispense electricity.

## 2. How v1 measures it from OCPP

Every port (EVSE) is in exactly one state at every millisecond:

| State | Meaning, from charger events |
|---|---|
| `Up` | Charger connected, and the port's last reported status is `Available`, `Occupied` or `Reserved`. |
| `Down` | Charger connected, and the port (or the whole station, EVSE 0) last reported `Faulted` or `Unavailable`. |
| `Offline` | The charger's connection to the CSMS is closed. A status message also proves the link is up. |
| `Unknown` | Before the port's first status report. Outside the measured period. |

For a period, generalising the year to any window:

```
total     = up + down + offline                    (unknown excluded)
outage    = down + offline
counted   = outage − min(excluded, outage)
uptime %  = (total − counted) / total × 100        null when total = 0
```

Offline time counts as outage. A port the CSMS can't reach can't be started.

## 3. Invariants

- **Conservation:** for every port and every UTC day, `up + down + offline + unknown = elapsed`. Time is split at UTC midnight, so daily buckets add up exactly (contract test `health-store.contract.ts` crosses midnight).
- **Time only moves forward:** a late, offline-queued event changes state from the time it is applied, never retroactively. That is conservative for operators, because it can't erase recorded downtime.
- **At most once:** each charger event is applied once (a `lastSeq` high-water mark).
- **One timeline:** all times are on the charger's clock, as normalised by `ocpp-ingestion` (its invariant 6). Without that, one event dated by the gateway's clock could push a port's clock into the future and freeze its accrual. This happened in the first live run and is now fixed and property-tested.

## 4. Exclusions: the `us-nevi-680.116@v1` pack

Reported uptime (`/v1/fleet/summary`, the dashboard's uptime tile) stays the unexcluded figure: it is
the conservative one, and charger-health never assigns a regulatory category. The NEVI report
(`GET /v1/compliance/nevi`) shows µ twice per port and for the fleet, without and with exclusions,
and lists every exclusion with its evidence.

Charger data can evidence two of the six permitted categories (design doc 0002 §6):

| Category | Evidenced by | The other four |
|---|---|---|
| Utility interruption | a failure case answered **Power** on `direct` evidence | Scheduled maintenance, vandalism, natural disaster and hours outside operation need operator records the platform doesn't ingest. Those outages stay counted. |
| Vehicle fault | a failure case answered **Vehicle** on `direct` evidence | |

**Outage segment** (charger-health). A maximal interval in which one port is in one outage state,
`Down` or `Offline`, with the seq and instant that opened and closed it, the state the port came
from and the state it went to next, and whether the whole station caused it (the connection dropped,
or EVSE 0 reported `Faulted` or `Unavailable`). Segments are written in the same transaction as the
time accruals, on the same clock, so a port's segments add up to its `down + offline` time exactly
(property test).

Two releases can share the database for a while: a rolling deploy, or a rollback and roll forward.
A release older than segments saves the aggregate without them. So each write records, per charger,
the aggregate seq its segments reach (`health.outage_segment_marks`). When the aggregate has moved
past that mark, the charger's open segments are dropped before new ones are written: their end was
never seen, and closing them later would stretch them across time the port may have been up. The
outage under way then stays counted with no segment to explain it, the conservative way.

**Which failure cases are about a segment.** Same charger; the same port, or any port when the
segment is station-wide; and the segment started between the attempt's start and its decision,
inclusive. Place and time, not evidence identity: a power cut opens its segment with a dropped
connection, which no failure case holds (ADR 0023).

**When a segment is excluded.** All of:

1. at least one failure case is about it;
2. every case about it is `direct` and in the same excludable domain (Power → utility interruption,
   Vehicle → vehicle fault);
3. it ended; the port came to it from a state other than `Down` or `Offline`, and went from it
   straight to `Up`. The segment is then the whole outage, and the port coming back by itself is what
   shows it would otherwise have worked.

Otherwise it stays counted, with one reason:

| Reason | Meaning |
|---|---|
| `NoFailureCase` | No failed attempt was under way where and when it started. |
| `NotPowerOrVehicle` | The cases about it name another side, Unknown, or name Power or Vehicle only by `pattern`. |
| `ConflictingAnswers` | Some cases evidence a category and others don't, or two cases evidence different categories. |
| `StillOpen` | It hadn't ended when the data stops. |
| `NotFollowedByUp` | The port went from it to another outage state. |
| `AfterAnotherOutage` | The port came to it from another outage state: it continues an outage that its cases don't explain from the start. A power cut that leaves the charger faulted after it reboots is two segments, an `Offline` one that is `NotFollowedByUp` and a `Down` one that is `AfterAnotherOutage`, so neither is excluded. |

An exclusion covers the part of its segment inside the report's window. Its record carries the
category, the minutes, the segment's state, station-wide flag and opening and closing seqs, and every
failure case behind it: attempt, rule, MREC code, attribution policy version, revision and evidence
(charger-event seqs). The pack is pure and computed when a report is asked for: a reclassification in
diagnostics changes the next report, and nothing is stored. Each port's time and the segments are read
from one snapshot (one read-only, repeatable-read transaction), so a segment that closed between two
reads can't pair with port time from before it closed.

**Invariants (property tests).** A port's excluded time never exceeds its outage time; exclusions on a
port never overlap; every exclusion names at least one `direct` case of its category; every excluded
segment came from no other outage state and went straight back to `Up`; every segment in the window
is either excluded or counted with a reason; the result doesn't depend on input order.

## 5. Worked example

One charger, two ports, one UTC day (1,440 minutes per port). This is the test
`us-nevi-680.116@v1: the worked example` in `modules/compliance/test/domain/nevi-uptime.test.ts`.

| Segment | Port | Cases about it | Verdict |
|---|---|---|---|
| 10:00–10:02 Offline, station-wide | 1 | a1: Power, `power.stop-reason`, CX015, attempt 09:55–10:03 | Excluded, utility interruption, 2 min |
| 10:00–10:02 Offline, station-wide | 2 | a1 (station-wide, so any port) | Excluded, utility interruption, 2 min |
| 11:40–11:41 Down | 1 | a2: Power, `power.fault-code`, CX006, decided 11:40 (the edge is inclusive) | Excluded, utility interruption, 1 min |
| 13:20–13:27 Down | 1 | a3: Charger, `charger.fault-code`, CX001 | Counted: `NotPowerOrVehicle` |

| | Outage | Excluded | µ | µ with exclusions |
|---|---|---|---|---|
| Port 1 | 10 min | 3 min | (1,440 − 10) / 1,440 = 99.3056% | (1,440 − 7) / 1,440 = 99.5139% |
| Port 2 | 2 min | 2 min | (1,440 − 2) / 1,440 = 99.8611% | 100% |
| Fleet | 12 min | 5 min | (2,880 − 12) / 2,880 = 99.5833% | (2,880 − 7) / 2,880 = 99.7569% |

## 6. Measured on the simulated fleets

Offline runs through the real bounded contexts (`node scenarios/src/cli/accuracy.ts <scenario>`), 14
days each. The accuracy CLI grades every exclusion against the simulator's own record of the faults
it played, which the pipeline never sees: an exclusion is wrong unless its outage began during a fault
of the side its category names.

| Scenario | Ports | Outage segments | Exclusions | Excluded of outage | µ → µ with exclusions | Wrong | Counted |
|---|---|---|---|---|---|---|---|
| baseline | 80 | 156 | 0 | 0 of 10,900.3 min | 99.3231% → 99.3231% | 0 | NoFailureCase 42, NotPowerOrVehicle 114 |
| mixed-faults | 80 | 1,132 | 519 | 889.0 of 10,849.5 min | 99.3262% → 99.3814% | 0 | NoFailureCase 40, NotPowerOrVehicle 573 |
| power-limited | 40 | 197 | 105 | 169.0 of 6,469.8 min | 99.1963% → 99.2173% | 0 | NoFailureCase 28, NotPowerOrVehicle 64 |

- Every outage that a power or vehicle fault began during a failed attempt was excluded: 519 of 519
  on mixed-faults, 105 of 105 on power-limited. All are utility interruptions.
- Baseline has no power faults, so nothing is excluded and the two figures match.
- Every port is above 97% with or without exclusions on these fleets. The exclusions matter at the
  margin, for a port near the threshold, and as the evidence an operator files.

## 7. What v2 does not do yet

- **No exclusion without a failed attempt.** A power cut with no driver mid-session stays counted
  (`NoFailureCase`), even when the charger's boot reason says the power was cut. Diagnosing station
  outages on their own is a later step.
- **No vehicle-fault exclusions in the simulator.** No simulated vehicle fault takes a port down, so
  that category is exercised by unit tests only.
- **A fault right after an attempt is decided stays counted.** Matching is by time, so a port that goes
  down seconds after a failed attempt was decided has no case about it.
- **A report is only as current as diagnostics.** It joins the failure cases decided so far. While
  diagnostics is behind, or before a reclassification, a report can count an outage that a later one
  excludes. A filing should be drawn after the period has closed and the pipeline has caught up.
- **The work grows with the range.** A report loads every segment and failure case in its range, then
  matches each segment against its own charger's cases. The API is read-only and bound to 127.0.0.1;
  it refuses a range over 400 days or one with one million or more failed attempts. A hosted API needs
  a cap on segments as well.
- **"Up" is reported, not proven.** A port that reports `Available` but fails every attempt counts as
  up. That is deliberate: it is the operator's number. The gap to FTCSR is the product's point.
  Detecting it per port (status-truth) is later work.
- **Operating hours** are assumed 24/7.
- **Annualisation:** the API reports any `[from, to)` window up to 400 days. A NEVI filing needs the
  calendar year per port.
