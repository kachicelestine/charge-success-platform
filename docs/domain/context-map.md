# Context map

How the bounded contexts relate (DDD strategic design). CI fails if a published topic or an
implemented module is missing from this page (`scripts/fitness/check-context-map.mjs`). Planned
contexts are marked *(planned)*.

```
 OCPP 1.6 / 2.0.1 / 2.1  ── external Published Language
        │  (gateway mirrors every frame: ocpp.frames.v1)
        ▼
 ┌──────────────────────┐   Open Host Service + Published Language: charger-events.v1
 │ ocpp-ingestion [ACL] │──────────────┬────────────────────────────┬───────────────────────────┐
 └──────────────────────┘              ▼                            ▼                           ▼
                             charging-sessions (core)      charger-health (core)      charger-identity (planned)
                              │ attempts.v1, sessions.v1     │ signals.v1, uptime.v1 (planned)
                              ▼  Customer/Supplier           ▼  Customer/Supplier
                             diagnostics (planned) ── failures.v1 ──▶ recovery (planned) ──[ACL]──▶ field-service tools
 sessions · failures · uptime ──(Conformist)──▶ compliance (planned) ── OHS + PL ──▶ NEVI / UK reports, OCPI
 Shared Kernel: packages/shared-kernel       Any CSMS: transparent behind the gateway (no model shared)
```

## Relationships

| Upstream → downstream | Pattern | Contract | Status |
|---|---|---|---|
| OCPP (Open Charge Alliance) → gateway | Published Language, transparent proxy | OCPP-J 1.6 / 2.0.1 / 2.1 | implemented |
| gateway → ocpp-ingestion | Published Language | `ocpp.frames.v1` | implemented |
| ocpp-ingestion → every other context | **Anti-corruption layer** + Open Host Service | `charger-events.v1` | implemented |
| ocpp-ingestion → charging-sessions | Customer/Supplier | `charger-events.v1` | implemented |
| ocpp-ingestion → charger-health | Customer/Supplier | `charger-events.v1` | implemented |
| charging-sessions → diagnostics, compliance, dashboards | Customer/Supplier | `attempts.v1`, `sessions.v1` | published; consumers planned |
| diagnostics → recovery | Customer/Supplier | `failures.v1` | planned (M2/M3) |
| charger-health → recovery, compliance | Customer/Supplier | `signals.v1`, `uptime.v1` | planned (M2) |
| upstream contexts → compliance | Conformist | the topics above, as they are | planned (M2) |
| recovery → field-service tools | Anti-corruption layer | their APIs | planned (M3) |
| gateway → any CSMS | Transparent proxy; nothing of the CSMS model enters ours | OCPP-J | implemented |

## Topics

| Topic | Key | Producer | Consumers | Schema |
|---|---|---|---|---|
| `ocpp.frames.v1` | chargerId | gateway (WAL shipper) | ocpp-ingestion | `packages/event-contracts/src/schemas/ocpp-frames.v1.ts` |
| `charger-events.v1` | chargerId | ocpp-ingestion (outbox) | charging-sessions, charger-health | `charger-events.v1.ts` |
| `attempts.v1` | chargerId | charging-sessions (outbox) | dashboards; diagnostics, compliance (planned) | `attempts.v1.ts` |
| `sessions.v1` | chargerId | charging-sessions (outbox) | compliance (planned) | `sessions.v1.ts` |

All four are FULL_TRANSITIVE compatible with `packages/event-contracts/baseline/` (`pnpm contracts:check`).
A breaking change means a new `.v2` topic, never an edit.

## In-process dependencies

Modules never import each other's code. The only shared code is `packages/shared-kernel` (IDs,
`Result`, time and units) and protocol or contract libraries: `packages/ocpp-protocol` is allowed in
ocpp-ingestion and charger-identity only; `packages/event-contracts` in any context. Composition
roots in `apps/*` wire modules together through their public `src/index.ts`. dependency-cruiser
enforces all of this (`.dependency-cruiser.cjs`).
