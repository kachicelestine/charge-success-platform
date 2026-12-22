# StationActivity (charging-sessions, core domain)

**Purpose.** Decide what drivers experienced at one station: open an attempt for every driver
intent, link it to energy delivery, and decide its outcome once with the versioned policies.

**Identity and lifecycle.** One per station (`chargerId`). Attempts and sessions are entities
inside it, referenced elsewhere by ID only (ADR 0008). Code:
`modules/charging-sessions/src/domain/station-activity.ts`, `attempt.ts`, `session.ts`,
`policies.ts`.

## Why the station, not the attempt

- A station-level fault or reboot decides every connector's attempt at once.
- The first-attempt rule looks at failures anywhere on the station.
- A tap that names no connector binds to whichever connector is plugged in next.

All three need one consistency boundary around the whole station.

## Invariants

1. One attempt per connector intent. A tap binds to a plug-in within 3 minutes. A plug-in after a
   rejected tap is absorbed.
2. The outcome is decided once, by `success-policy/v1`, and is then immutable.
3. The first-attempt flag (`first-attempt/v1`) is set once, when the attempt opens.
4. Delivered energy never decreases, and a session ends exactly once.
5. Re-applying a charger event at or below the high-water `seq` changes nothing.

## Commands → events

| Command | Domain events → integration events |
|---|---|
| `ApplyChargerEvent` (a batch of `charger-events.v1`) | `AttemptStarted`, `AttemptSucceeded`, `AttemptFailed` → `attempts.v1` (full snapshot each time); `SessionStarted`, `SessionEnded` → `sessions.v1` |

Integration events are mapped from domain events in `adapters/outbound/contract-mapper.ts` and
written to the outbox in the same transaction. Event IDs are `${chargerId}:out:${seq}`.

## Measured (baseline, live)

| | |
|---|---|
| State size | **1.4 KB** average per station. It holds open attempts and sessions per connector, plus a compact decision history (time and failed or not) for the first-attempt rule. Decided attempts live in the `charging.attempts` projection |
| Throughput | about 7 attempts per station-day (4,054 attempts, 40 stations, 14 days) |
| Saves | 35 versions per station over the run |
