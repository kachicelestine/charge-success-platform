# Vehicle identification spec: what a car's own ID may tell us, and what is kept

- Status: **v1, in force** · 2026-12-25
- Pseudonym form: `csp-vehicle-id/v1` (the digest's domain separator)
- Code: [`vehicle-id.ts`](../../modules/ocpp-ingestion/src/domain/vehicle-id.ts) (recognising,
  pseudonymising and reading vehicle IDs),
  [`ingest-frames.ts`](../../modules/ocpp-ingestion/src/application/commands/ingest-frames.ts)
  (where it happens), [`hmac-token-hasher.ts`](../../modules/ocpp-ingestion/src/adapters/outbound/hmac-token-hasher.ts)
  (the digest)
- Owner: `ocpp-ingestion` (the anti-corruption layer)
- Contract: `charger-events.v1`, event `AuthorizationResolved`, field `vehicle`
  ([schema](../../packages/event-contracts/src/schemas/charger-events.v1.ts))
- Design: [design doc 0002](../design/0002-m2-why-charging-fails.md) §4.5 · decision: ADR 0013

This document is the contract for how a vehicle ID is recognised, what replaces it, and what
`charger-events.v1` says about it. Code that disagrees with it is a bug. Changing the pseudonym's
form means a new domain separator and a new revision of this document.

## 1. The question

With Autocharge, a car authorises a charge by itself: the charger sends the car's MAC address as the
ID token. That makes "which car was this?" answerable for the first time, which vehicle cohorts and
the interoperability matrix need (design doc 0002 §4.5). It also puts an identifier of a person's
car in every frame that carries it. This spec keeps what the platform needs from the ID, and
nothing else (ADR 0013).

## 2. What counts as a vehicle ID

| Where | Example (documentation addresses) | Read as |
|---|---|---|
| A string that starts with `VID:` (any case), in any field of any message | 1.6 `Authorize` `{"idTag": "VID:00005E005301"}` | Autocharge (OCPP 1.5 and later) |
| A `VID:` address inside another string | a CALLERROR description `"unknown car VID:00-00-5E-00-53-01"` | the same, wherever it is written |
| The `idToken` of a 2.0.1 IdToken whose `type` is `MacAddress` | `{"idToken": {"idToken": "00:00:5E:00:53:01", "type": "MacAddress"}}` | OCPP 2.0.1's own token type |

An address is 6 or 8 octets in hex, upper or lower case, with or without `:` or `-` between
octets. A `VID:` token whose rest isn't an address is still a vehicle ID, of administration
`Unknown`: it is pseudonymised just the same.

**Not recognised:** an address written without `VID:` in a field that isn't a `MacAddress` token,
such as a vendor's `DataTransfer` blob carrying a raw EVCCID. Nothing reads those fields, but they
are stored as received (§7).

## 3. What replaces it

Pseudonymising happens in the ingest use case, before the FrameStream aggregate reads the frame and
before the store writes it. It is applied to the parsed frame and to the raw text: each ID is
replaced where it appears as a JSON string, and every other byte is kept. An ID written with JSON
escapes isn't found that way, so the frame is then written out again from its parsed form.

| The address | Pseudonym (`VID:` token) | Pseudonym (`MacAddress` token) |
|---|---|---|
| Universally administered (the Local bit, 0x02 of the first octet, is zero) | `VID:` + the 6-hex prefix + `*` + 9 digest characters, e.g. `VID:00005E*k3m7q2xab` | `00005E*k3m7q2xab` |
| Locally administered (the Local bit is one) | `VID:local*` + 10 digest characters | `local*` + 10 |
| Not an address | `VID:other*` + 10 digest characters | `other*` + 10 |

- **The digest** is HMAC-SHA256 under the token pepper of `csp-vehicle-id/v1|mac:` and the address
  as upper-case hex without separators (`|raw:` and the value, when it isn't an address), in
  lowercase base32 (RFC 4648 alphabet, no padding), cut to the length above.
- **One car, one pseudonym**, however its address is written: `00:00:5e:00:53:01` and
  `00005E005301` give the same one.
- **At most 20 characters**, so a pseudonymised 1.6 frame still has a valid `idTag` (CiString20).
- **Idempotent.** A pseudonym is recognised by its form (an address can't contain `*`) and left as
  it is. A replay of stored frames through the same use case therefore reads exactly what the live
  pipeline read.
- **The token hash** of a vehicle ID is the usual keyed hash of its pseudonym, so `tokenHash` still
  links one car's attempts.

## 4. What `charger-events.v1` says

`AuthorizationResolved` (from `Authorize`, 1.6 `StartTransaction` and 2.0.1 `TransactionEvent`)
carries an optional `vehicle` when the token was a vehicle ID, and no `vehicle` field otherwise:

| Field | Values | Meaning |
|---|---|---|
| `idType` | `MacAddress` (extensible) | The kind of vehicle ID |
| `administration` | `Universal`, `Local`, `Unknown` (extensible) | Whether the prefix names a vendor; `Unknown`: not an address |
| `prefix` | `AA-BB-CC`, or null | The 24-bit vendor prefix (OUI), only when `Universal` |

Consumers may group by `prefix` and count by `administration`. They must not treat `prefix` as a
car maker without a source that maps it: a prefix can belong to the maker of the car's charging
module rather than the car.

## 5. What is kept, and where

| Place | Holds the address? | For how long |
|---|---|---|
| Gateway WAL | Yes | Until the frame is mirrored (bounded, ADR 0007) |
| Kafka `ocpp.frames.v1` | Yes | The topic's retention, 30 days |
| `ingestion.frames` | No: the pseudonym | No limit: the evidence store |
| `charger-events.v1` and everything downstream | No: the signature and the token hash | Each topic's retention; read models as they are |

## 6. Simulated vehicle IDs

Simulated cars use addresses no vendor owns: RFC 9542's documentation values `00-00-5E-00-53-00`
to `00-00-5E-00-53-FF` (§2.1.4; there is no documentation OUI, §1.3), or locally administered
addresses. Never a real vendor's prefix. A documentation address reads as `Universal` with prefix
`00-00-5E`, the IANA OUI.

## 7. Known limits

- **The transit copies.** The WAL and `ocpp.frames.v1` keep the address for up to 30 days.
  Pseudonymising in the gateway would remove them, at the cost of parsing payloads and holding the
  pepper in the charging path (ADR 0013, alternatives).
- **Addresses outside the recognised forms** (§2) are stored as received.
- **Card UIDs** are stored as received, as before (threat model). They need their own decision,
  because card holds match attempts by their hash.
- **Rotating the pepper** changes every pseudonym: a car seen on both sides of a rotation looks
  like two cars.
- **Collisions.** 45 digest bits per prefix (50 for local and other addresses): two cars could
  share a pseudonym only past millions of cars under one prefix, and attempt rules read one
  station's recent attempts.

## 8. Revisions

- **v1** (2026-12-25): this document.
