# ocpp-ingestion

Bounded context · **anti-corruption layer** · owner: platform team (CODEOWNERS)

## Purpose

Turns mirrored OCPP-J traffic (1.6, 2.0.1, and 2.1 read as 2.0.1) into one canonical, version-neutral
stream of `ChargerEvent`s. It makes no business decisions: it translates, deduplicates, orders and
flags data-quality problems. No OCPP type leaves this context.

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Frame stream | The `FrameStream` aggregate: everything ingestion remembers about one charger |
| Connection | One WebSocket session through the gateway, identified by `connectionId`; its records carry a gap-free `seq` |
| Mirror gap | Records the gateway could not mirror (WAL full); reported by the gateway (`MirrorGap`) or detected here |
| `OcppTransactionId` | The OCPP transaction identifier. Never called a session: sessions belong to charging-sessions |
| Event time | The charger's timestamp; when a message has none, `receivedAt − skew` from the last live timestamped message |
| Vehicle ID | A car's own ID token (Autocharge `VID:`, or a 2.0.1 `MacAddress` token), pseudonymised before a frame is stored or read ([spec](../../docs/specs/vehicle-identification.md), ADR 0013) |
| Vehicle signature | What a vehicle ID says on `AuthorizationResolved.vehicle`: administration and, only when universal, the vendor prefix |

## Events

- **Consumes** `ocpp.frames.v1` (key = chargerId), written by the gateway.
- **Publishes** `charger-events.v1` (key = chargerId) through the transactional outbox. 17 event
  types (`CHARGER_EVENT_TYPES`). `AuthorizationResolved` carries a `vehicle` signature when the
  token was a vehicle ID. Each event has a deterministic ID `${chargerId}:${seq}` and a
  gap-free, per-charger `seq` that every downstream context deduplicates on.
  Data-quality facts that downstream must know about are published too: `SequenceGapDetected`,
  `MirrorGapDetected`, `OcppCallTimedOut`, `OcppCallFailed`.
- **Observed, not published:** handling notes (`DuplicateFrameDropped`, `ReplayDropped`,
  `MessageIdReused`, `UncorrelatedResponse`, `FrameRejected`) go to metrics through `IngestionObserver`.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `IngestionUnitOfWork` / `IngestionTransaction` | outbound | `InMemoryIngestionStore`, `PostgresIngestionStore` (schema `ingestion`) |
| `TokenHasher` | outbound | `hmacTokenHasher` (HMAC-SHA256 with a pepper: `hash` for every token, so raw RFID UIDs never leave the context; `pseudonym` for a vehicle ID's digest), `simulatedTokenHasher` (unkeyed FNV-1a, simulated data only) |
| `IngestionObserver` | outbound | `silentObserver`, the pipeline's metrics observer |
| `createFramesBatchHandler` | inbound | the pipeline's Kafka consumer, the offline pipeline, tests |

## Invariants (FrameStream)

1. A record at or below its connection's high-water `seq` is a replay and changes nothing.
2. `(direction, messageType, messageId)` is accepted once per connection; a retransmission with a different body is flagged.
3. A 2.0.1 `seqNo` gap is reported exactly once per gap.
4. Offline-queued messages (`offline=true`) are tagged and processed by event time, never silently reordered.
5. Emitted events get a gap-free, monotonic `seq` per charger.
6. A CALL unanswered for 60 s of event time emits `OcppCallTimedOut` before any later event.
7. No vehicle ID reaches the aggregate or the evidence store: the ingest use case pseudonymises it
   first, and pseudonymising a stored frame again changes nothing, so a replay reads what live read.

## Storage (schema `ingestion`)

`frame_streams` (the aggregate as JSON, optimistic `version`), `frames` (the evidence store, as
received except that vehicle IDs are pseudonymised; a TimescaleDB hypertable on `received_at` when
available), `outbox`. Migrations: `src/adapters/outbound/postgres/migrations.ts`.

## Tests

`test/domain` specs and properties (replays, retransmissions, determinism; 200 runs each) ·
`test/application` use case · `test/adapters` the store contract, run against the in-memory store
and against real Postgres (`*.int.test.ts`).
