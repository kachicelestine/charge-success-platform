# charging-sessions

Bounded context · **core domain** · owner: charging-success team (CODEOWNERS)

## Purpose

Decides what drivers experienced. From canonical charger events it infers **attempts** (a driver's
intent to charge, whether or not a transaction ever starts), links them to **sessions** (energy
delivery), decides each attempt's outcome with the versioned `SuccessPolicy`, marks first attempts
with the `FirstAttemptPolicy`, and answers first-time charge success (FTCSR) queries.

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Attempt | A driver's intent at a connector: plug-in, card tap or app start. Opened once per intent, decided once |
| First attempt | Not a retry: no failed attempt on the same station was decided in the 10 minutes before it (FirstAttemptPolicy v1) |
| Successful attempt | ≥ 200 Wh **and** ≥ 2 min of charging within 15 min of the attempt start (SuccessPolicy v1) |
| Session | Our record of energy delivery, referencing attempts by ID. Not an OCPP transaction |
| FTCSR | Successful first attempts ÷ decided first attempts (`docs/specs/metric-ftcsr.md`) |
| Station activity | The `StationActivity` aggregate: every connector's open attempt and session at one station |

## Events

- **Consumes** `charger-events.v1` (from ocpp-ingestion). Deduplicates on the per-charger `seq`.
- **Publishes** through the transactional outbox, mapped from domain events in `contract-mapper.ts`:
  - `attempts.v1`: `AttemptStarted`, `AttemptSucceeded`, `AttemptFailed` (full snapshot each time).
  - `sessions.v1`: `SessionStarted`, `SessionEnded`.
  Event IDs are `${chargerId}:out:${seq}`.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `ChargingUnitOfWork` / `ChargingTransaction` | outbound | `InMemoryChargingStore`, `PostgresChargingStore` (schema `charging`) |
| `ChargingReadModel` | outbound (query) | the same two stores; the `charging.attempts` projection |
| `applyChargerEvents` | command | `createChargerEventsBatchHandler` (Kafka consumer, offline pipeline) |
| `chargingQueries` | query | the API (`apps/api`) |

## Invariants (StationActivity, ADR 0008)

1. One attempt per connector intent; a tap before plug-in binds to the next plug-in within 3 minutes.
2. An outcome is decided only by the versioned SuccessPolicy, once; a decided attempt is immutable.
3. The first-attempt flag is set once, when the attempt opens.
4. Delivered energy never decreases; a session ends exactly once.
5. Re-applying an event at or below the station's high-water `seq` changes nothing.

## Storage (schema `charging`)

`station_activity` (aggregate JSON + `version`), `attempts` (read model, projected in the same
transaction), `outbox`.

## Tests

28 Given-When-Then specs (every simulated behaviour × OCPP 1.6 and 2.0.1) · properties: one attempt
per intent under replay chaos, determinism, FTCSR ∈ [0, 1], monotonic energy · the store contract
against in-memory and Postgres, with read-model answers compared to an in-memory oracle.
