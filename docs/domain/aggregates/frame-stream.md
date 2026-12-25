# FrameStream (ocpp-ingestion)

**Purpose.** Turn one charger's at-least-once, possibly duplicated and reordered frame mirror into
a clean, gap-free stream of canonical charger events. It makes no business decisions.

**Identity and lifecycle.** One per charger (`chargerId`), created by the charger's first mirrored
record, never deleted. Code: `modules/ocpp-ingestion/src/domain/frame-stream.ts`.

## State (plain JSON, bounded)

| Field | Holds | Bound |
|---|---|---|
| `connections` | each connection's last applied gateway `seq` (high-water mark) | recent connections only |
| `recentKeys` | `(direction, type, messageId)` → payload hash, for retransmission dedupe | fixed window |
| `pending` | CALLs awaiting a reply: `at`, `sentAt`, `clockUnknown`, `offline`, and the context the reply needs (token hash, vehicle signature, EVSE) | answered or timed out |
| `transactions` | OCPP transaction context (`OcppTransactionId` → connector, start) | open transactions |
| `skewMs` | receive clock − charger clock | one number |
| `held` | drafts waiting for the charger clock | `maxHeld` 32, or 10 s of receive time |
| `eventSeq` | the last charger-event `seq` assigned | — |

## Invariants

1. A mirrored record is applied at most once (per-connection high-water mark).
2. A retransmitted OCPP message (same key, same payload) is accepted once. A reused ID with a
   different payload is a new message.
3. A 2.0.1 `seqNo` gap is reported exactly once.
4. Offline-queued messages keep their charger timestamp and are tagged, never reordered.
5. Emitted events carry a gap-free, monotonic per-charger `seq`.
6. One timeline per charger: everything is dated on the charger clock, and output doesn't change
   when the receive clock shifts by a constant.
7. Every CALL is tracked until its reply or time-out.
8. It never sees a vehicle ID: the ingest use case pseudonymises frames before they reach it, so
   its state and events hold a vehicle's signature and token hash, never the address (ADR 0013).

## Commands → events

| Command | Events (published as `charger-events.v1`) |
|---|---|
| `AcceptFrame` (a batch of `ocpp.frames.v1` records) | `ChargerConnected`, `ChargerDisconnected`, `ChargerBooted`, `ConnectorStatusReported`, `EVConnected`, `AuthorizationResolved`, `TransactionStarted`, `MeterSampled`, `ChargingStateChanged`, `TransactionEnded`, `RemoteCommandIssued`, `HeartbeatObserved`, `DeviceEventReported`, `OcppCallFailed`, `OcppCallTimedOut`, `SequenceGapDetected`, `MirrorGapDetected` |

Data-quality notes (`DuplicateFrameDropped`, `UncorrelatedResponse`, `UnknownProtocol`) go to an
observer for metrics. They aren't charger events.

## Measured (baseline, live)

| | |
|---|---|
| State size | **11.2 KB** average, 11.2 KB max, per charger (`pg_column_size`) |
| Input | 208 mirrored records per charger-day (116,484 records, 40 chargers, 14 days) |
| Output | about 106 charger events per charger-day |
| Saves | 35 versions per charger over the run: one save per charger per batch, not per record |

**Concurrency.** Keyed by `chargerId`, the same as the Kafka partition key, so one consumer owns
each stream. The `version` check only fences a consumer that lost its partition (ADR 0009).
