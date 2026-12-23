# StationDiagnosis (diagnostics, core domain)

**Purpose.** Decide who failed for every failed attempt at one station, from the station's own
evidence. Give each answer once, and append a revision when a late fact changes it.

**Identity and lifecycle.** One per station (`chargerId`). Failure cases are entities inside it,
referenced elsewhere by attempt ID (ADR 0020). Code:
`modules/diagnostics/src/domain/station-diagnosis.ts`, `attribution-policy.ts`, `attribution.ts`,
`fact.ts`, `mrec.ts`.

## Why the station, not the failure

- A case's answer depends on the station's facts around the attempt: its EVSE's statuses, its
  transactions, station-wide boots and operator commands.
- The attempt and its evidence arrive on two topics, both keyed by station, with no order between
  them.
- A late fact can change answers already given, and it must find every case whose window it falls
  in.

All three need the station's recent facts and its cases inside one consistency boundary.

## Invariants

1. Each charger event and each attempt event is applied at most once (one `seq` high-water mark per
   topic).
2. Each failed attempt gets exactly one failure case.
3. A case has one domain, or Unknown with a reason, and an MREC code or the reason none applies.
4. A case is classified once its window is complete: charger time past its decision plus two
   minutes, or a flush.
5. The evidence bundle is never empty, and the case records the policy version that decided it.
6. Reclassification appends a revision. An unchanged answer emits nothing.
7. The answer depends on which facts are in the window, not on how the two topics interleave.

## Commands → events

| Command | Domain events → integration events |
|---|---|
| `Diagnose` (a batch of facts from `charger-events.v1`, or of attempt events from `attempts.v1`) | `FailureClassified`, `FailureReclassified` → `failures.v1` (full snapshot each time) |
| `FlushAll` (the end of an offline run) | `FailureClassified` for every pending attempt |

Integration events are mapped from domain events in `adapters/outbound/contract-mapper.ts` and
written to the outbox in the same unit of work. Event IDs are `${chargerId}:f:${seq}`.

## What it holds, and for how long

| Part | Kept |
|---|---|
| Evidence facts (not heartbeats, meter values or other events no rule reads), each with the charger time it arrived | 6 hours behind the slower of the two topics; at most 30 days (the input topics' retention) behind the charger's own events |
| Pending failed attempts | Until their window is complete; facts in their windows are never pruned |
| Classified cases | While a late fact could still fall in their window (the same retention) |

Pruning runs in 5-minute steps, so a busy station doesn't rescan its facts on every event.

## Measured (offline, simulated)

40 chargers over 14 days, every save of the aggregate (one per station per batch of up to 500
charger events):

| | `mixed-faults` (seed 20) | `baseline` (seed 42) |
|---|---|---|
| Saves | 501 | 506 |
| Size as JSON, p50 · p95 · max | 6.9 · 22.0 · 26.9 KB | 6.3 · 20.2 · 23.6 KB |
| Facts held, p50 · p95 · max | 35 · 134 · 168 | 35 · 123 · 144 |
| Classified cases held, p95 · max | 3 · 4 | 2 · 3 |
| Pending attempts, max | 1 | 1 |
| `failures.v1` events | 1,475 | 978 |
| **Attempts 14 days behind** (every charger event first): size max · facts max | 114.8 KB · 725 | 108.9 KB · 682 |

Stored as one JSON row per station in Postgres (`diagnostics.station_diagnosis`). The offline sizes
above are what each row holds; a busier station holds more facts: the bound is the retention, not a
count.
