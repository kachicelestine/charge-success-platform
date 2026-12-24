# StationDiagnosis (diagnostics, core domain)

**Purpose.** Decide who failed for every failed attempt at one station, from the station's own
evidence. Give each answer once, and append a revision when a late fact changes it.

**Identity and lifecycle.** One per station (`chargerId`). Failure cases are entities inside it,
referenced elsewhere by attempt ID (ADR 0020). Code:
`modules/diagnostics/src/domain/station-diagnosis.ts`, `attribution-policy.ts`, `attribution.ts`,
`fact.ts`, `supply.ts`, `mrec.ts`. Since slice 4d it also holds the station's supply verdicts
(ADR 0022).

## Why the station, not the failure

- A case's answer depends on the station's facts around the attempt: its EVSE's statuses, its
  transactions, station-wide boots and operator commands.
- The attempt, its evidence and its session's supply verdict arrive on three topics, all keyed by
  station, with no order between them.
- A late fact can change answers already given, and it must find every case whose window it falls
  in.

All three need the station's recent facts, verdicts and cases inside one consistency boundary.

## Invariants

1. Each charger event, attempt event and supply verdict is applied at most once (one `seq`
   high-water mark per topic); the first verdict for a transaction end wins.
2. Each failed attempt gets exactly one failure case.
3. A case has one domain, or Unknown with a reason, and an MREC code or the reason none applies.
4. A case is classified once its window is complete: charger time past its decision plus two
   minutes, or a flush. Under `attribution/v2`, a case whose transaction ended also waits for that
   session's supply verdict, up to 10 more minutes of charger time; a later verdict re-runs the
   rules and appends a revision only if the answer changes.
5. The evidence bundle is never empty, and the case records the policy version that decided it.
6. Reclassification appends a revision. An unchanged answer emits nothing.
7. The answer depends on which facts and verdicts are in the window, not on how the three topics
   interleave.
8. A verdict is matched to its transaction end by that end's `seq`, never by transaction ID or by
   arrival, so it counts for a case exactly when its transaction end does.
9. A case still waiting for a verdict keeps its evidence: it holds the prune horizon at its start,
   up to the 30-day cap. Past the cap it stops waiting.

## Commands → events

| Command | Domain events → integration events |
|---|---|
| `Diagnose` (a batch of facts from `charger-events.v1`, of attempt events from `attempts.v1`, or of supply verdicts from `signals.v1`) | `FailureClassified`, `FailureReclassified` → `failures.v1` (full snapshot each time) |
| `FlushAll` (the end of an offline run) | `FailureClassified` for every pending attempt |

Integration events are mapped from domain events in `adapters/outbound/contract-mapper.ts` and
written to the outbox in the same unit of work. Event IDs are `${chargerId}:f:${seq}`.

## What it holds, and for how long

| Part | Kept |
|---|---|
| Evidence facts (not heartbeats, meter values or other events no rule reads), each with the charger time it arrived | 6 hours behind the slower of charger events and attempts; at most 30 days (the input topics' retention) behind the charger's own events |
| Pending failed attempts | Until their window is complete; facts in their windows are never pruned |
| Classified cases | While a late fact could still fall in their window (the same retention) |
| Supply verdicts (one per transaction end: the verdict and the `seq`s behind it) | With the facts, by the charger time of the transaction end they summarise |
| Cases waiting for a verdict | Until it comes; they hold the facts from their start on, up to the 30-day cap |

Pruning runs in 5-minute steps, so a busy station doesn't rescan its facts on every event.

## Measured (offline, simulated)

14 days, every save of the aggregate (one per station per batch of up to 500 events on any of its
three topics), with `attribution/v2`. `attribution/v1` on the same code gives the same sizes: the
verdicts are held whatever the policy reads.

| | `mixed-faults` (seed 20, 40 chargers) | `baseline` (seed 42, 40 chargers) | `power-limited` (seed 7, 20 chargers) |
|---|---|---|---|
| Saves | 751 | 758 | 470 |
| Size as JSON, p50 · p95 · max | 15.5 · 23.4 · 28.7 KB | 14.2 · 21.3 · 25.3 KB | 16.8 · 26.4 · 33.9 KB |
| Facts held, p50 · p95 · max | 89 · 137 · 168 | 82 · 125 · 144 | 98 · 158 · 187 |
| Supply verdicts held, p50 · p95 · max | 3 · 17 · 21 | 3 · 16 · 20 | 4 · 20 · 26 |
| Classified cases held, p95 · max | 3 · 4 | 2 · 3 | 3 · 5 |
| Pending attempts, max | 1 | 1 | 1 |
| `failures.v1` events | 1,475 | 978 | 543 |
| **Catching up** (every charger event and verdict first, attempts 14 days behind): size max · facts max · cases max | 119.5 KB · 725 · 4 | 113.8 KB · 682 · 3 | 153.1 KB · 919 · 4 |
| **Verdicts last** (charger events, then attempts, then verdicts): size max · cases max | 129.7 KB · 49 | 107.2 KB · 34 | 150.6 KB · 39 |

**What changed in slice 4d, and what didn't.** Before it, `mixed-faults` saved 501 times, at 6.9 ·
22.0 · 26.9 KB and 35 · 134 · 168 facts; `baseline` 506 times, at 6.3 · 20.2 · 23.6 KB.
- Each batch of verdicts saves the station too: about 250 more saves per scenario.
- Those saves come right after the charger events they summarise, when the station holds the most
  facts. So the median rose (35 to 89 facts on `mixed-faults`) while the p95 and the maximum barely
  moved (134 to 137, 168 to 168). The median moved because of when saves are sampled, not because
  the aggregate holds more: saves after an attempts batch hold 15 facts at the median, saves after a
  charger-event or verdict batch about 104.
- The maximum grew by the verdicts held: 26.9 to 28.7 KB with up to 21 verdicts.
- **Verdicts last** is the worst order for the wait: every case is decided without its verdict and
  then held, waiting, until the verdict arrives, so up to 49 cases sit in one station. Each verdict
  then re-runs its case; on `power-limited` the drained drivers' answers become Power as revision 2,
  and the final answers equal a normal run's (`scenarios/test/ground-truth.test.ts`).

Stored as one JSON row per station in Postgres (`diagnostics.station_diagnosis`). The offline sizes
above are what each row holds; a busier station holds more facts: the bound is the retention, not a
count.
