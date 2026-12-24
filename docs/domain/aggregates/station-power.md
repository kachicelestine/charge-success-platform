# StationPower (charger-health, core domain)

**Purpose.** For every transaction that ends at one station, say how much power the site could
offer it, against the most the station has offered, and whether back-to-back sessions drained the
site. Publish one summary per transaction end on `signals.v1`.

**Identity and lifecycle.** One per station (`chargerId`), created at the station's first relevant
charger event and kept for good: its state stays small. Open transactions and chain links are
entities inside it. Code: `modules/charger-health/src/domain/station-power.ts`; spec:
[power-signals.md](../../specs/power-signals.md); decision: ADR 0021.

## Why the station, not the session

- A session's verdict compares it with the **station's reference**: the most the station has ever
  offered, which every session can raise.
- Depletion is a pattern across **back-to-back sessions**, on any of the station's EVSEs, because
  they share the station's supply.
- The readings, starts and ends all arrive on `charger-events.v1`, keyed by station, in order.

All three need the station's history inside one consistency boundary, and the single input topic
gives it a single writer.

## Invariants

1. Each charger event applies at most once (`lastSeq` high-water mark).
2. Every `TransactionEnded` gets exactly one `SessionPowerSummarised`, `Unknown` included, even for a
   transaction whose start or readings the station never saw.
3. The evidence is never empty and never later than the transaction end (`sourceSeq`).
4. The reference only grows.
5. A verdict reads only the station's own past: the session and the chain that ended before it. It
   never changes once published.
6. The chain keeps at most `maxChain` (10) links. A transaction with no reading and no end for 2 days
   is dropped.

## Commands → events

| Command | Domain events → integration events |
|---|---|
| `ApplyPowerEvents` (a batch of observations mapped from `charger-events.v1`: transaction started, meter sampled, transaction ended, time advanced) | `SessionPowerSummarised` → `signals.v1` |

Integration events are mapped in `adapters/outbound/power-contract-mapper.ts` and written to the
outbox in the same unit of work as the aggregate and the read model row. Event IDs are
`${chargerId}:power:${seq}`.

## What it holds

| Part | Kept |
|---|---|
| Reference power | For good (one number) |
| Open transactions: first and last reading time, sums and counts of offered and drawn power, the lowest offer and its seq | Until the transaction ends, or for 2 days without a reading |
| The current chain: per ended session, start, end, lowest offer, and the seqs of that reading and of the end | Until a session starts more than 15 minutes after the last one ended, or ends without a reading; at most 10 links |

## Measured (offline, simulated)

Every save of the aggregate (one per station per batch of up to 500 charger events), 14 days:

| | `power-limited` (seed 7, 20 chargers) | `mixed-faults` (seed 20, 40 chargers) | `baseline` (seed 42, 40 chargers) |
|---|---|---|---|
| Saves | 157 | 251 | 253 |
| Size as JSON, p50 · p95 · max | 253 · 907 · 1,483 bytes | 248 · 476 · 482 bytes | 249 · 478 · 482 bytes |
| Open transactions, max | 1 | 1 | 1 |
| Chain links, p50 · p95 · max | 1 · 4 · 8 | 1 · 1 · 2 | 1 · 1 · 2 |
| `signals.v1` events | 2,219 | 3,039 | 2,920 |

Stored as one JSON row per station in Postgres (`health.station_power`), with one row per summary
in `health.session_power` and the outbox in `health.outbox`. The size bound is the policy's: a
station with many EVSEs holds one open transaction per busy EVSE and at most 10 chain links.
