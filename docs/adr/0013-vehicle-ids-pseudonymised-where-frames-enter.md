# 0013 · Vehicle IDs are pseudonymised where frames enter, and never stored

- Status: Accepted · 2026-12-25
- Context: design doc [0002](../design/0002-m2-why-charging-fails.md) §4.5 (vehicle cohorts); the
  [vehicle-identification spec](../specs/vehicle-identification.md); the
  [threat model](../threat-model.md), *Driver identifiers exposed*

## Context

**Autocharge** lets a car start a charge by plugging in: the charger sends the car's MAC address to
the CSMS as an ID token. The Autocharge specification puts it in the `idTag` as `VID:` followed by
the address, 6 or 8 octets, from OCPP 1.5 on. A CSMS that doesn't know the car must not make the
charger show a failure: the charger waits for another way to authorise, a card or an app
([Autocharge specification](https://github.com/Autocharge-EV/Autocharge), `autocharge-final.pdf`,
read 2026-12-25). OCPP 2.0.1 gives the address its own token type, `MacAddress` (`IdTokenEnumType`;
read in the ocpp-go v0.18.0 types and the `ocpp` package docs, 2026-12-25). EVerest's charger stack
can act as the token provider, converting the EV's ID from ISO 15118 into the Autocharge format
(`enable_autocharge`, off by default; EvseManager reference, EVerest 2026.10.1, read 2026-12-25).

**A MAC address identifies a car, and so its owner.** A universally administered address is unique
to the device and doesn't change, and every charger the car plugs into sees the same one. Under the
GDPR that is personal data: an *online identifier* (Art. 4(1)), and Recital 30 names device
identifiers. The data must be limited to what is necessary (Art. 5(1)(c)) and kept in identifiable
form no longer than needed (Art. 5(1)(e)). Pseudonymisation is defined in Art. 4(5)
([Regulation (EU) 2016/679](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32016R0679),
read 2026-12-25). The platform's data is simulated, but the design has to hold for real data.

**Today a vehicle ID would be kept forever.** `ocpp-ingestion` stores every frame as received in
`ingestion.frames`, with no retention limit, because every metric and every NEVI exclusion points
back to it. Derived data already carries only a keyed hash of each token (`tokenHash`).

**What the platform needs from a vehicle ID:**
1. to tell one car from another: the same car's next attempt, and later its cohort. A keyed hash
   gives that;
2. the vendor prefix (OUI), for vehicle cohorts. It names a vendor only when the address is
   universally administered: RFC 9542 §2.1.1, the Local bit (0x02 of the first octet) is zero
   ([RFC 9542](https://www.rfc-editor.org/rfc/rfc9542.html), April 2024, read 2026-12-25);
3. evidence that an attempt was authorised by the car rather than a card: the form of the token.

It never needs the address itself. The platform authorises nothing: the CSMS does.

## Decision

1. **A vehicle ID is:**
   - a string that starts with `VID:`, in any field of any message;
   - a `VID:` address inside any other string, such as an error description;
   - the `idToken` of a 2.0.1 IdToken whose `type` is `MacAddress`.
2. **It is pseudonymised where frames enter `ocpp-ingestion`**, before the FrameStream aggregate
   reads the frame and before the store writes it. The ingest use case replaces it in the parsed
   frame and in the raw text, keeping every other byte. The pseudonym keeps the 24-bit prefix only
   for a universally administered address, plus a digest: `VID:00005E*` and 9 base32 characters,
   or `VID:local*` or `VID:other*` and 10. A 2.0.1 `MacAddress` token has the same form without
   `VID:`. The digest is an HMAC-SHA256 under the token pepper, of the address in one canonical
   form with a domain separator, so a car has one pseudonym however its address is written. Every
   form is 20 characters at most: still a valid OCPP 1.6 `idTag`.
3. **Pseudonymising is idempotent.** A pseudonym is recognised (an address can't contain `*`) and
   left as it is. A replay of the stored evidence goes through the same use case and reads exactly
   what the live pipeline read, so *live equals replay* holds without a special case.
4. **`charger-events.v1` carries the signature, not the ID.** `AuthorizationResolved` gains an
   optional `vehicle`: `idType` (`MacAddress`), `administration` (`Universal`, `Local` or
   `Unknown`) and `prefix`. This is an allowed change to a `.v1` topic. `tokenHash`, a keyed hash
   of the pseudonym, stays the car's identity downstream.
5. **Raw frames keep no retention limit.** With vehicle IDs pseudonymised, they hold no vehicle
   address and stay the evidence store. The copies before ingestion keep the address only for as
   long as they already keep anything: the gateway's WAL until a frame is mirrored, and Kafka's
   `ocpp.frames.v1` for its 30-day retention.
6. **Simulated cars use addresses no vendor owns:** RFC 9542's documentation values
   (`00-00-5E-00-53-00` to `-FF`, §2.1.4; there is no documentation OUI, §1.3), or locally
   administered addresses. Never a real vendor's prefix.

## Consequences

- **The address exists only in transit:** the gateway's WAL, bounded and until mirrored, and
  `ocpp.frames.v1`, 30 days. Nothing ingestion stores or publishes holds it.
- **A stored frame that carried a vehicle ID is no longer byte for byte as received.** The ID is
  replaced and every other byte kept. An ID written with JSON escapes isn't found that way, so
  that frame is written out again. The evidence that the car authorised survives in the token's
  form and prefix.
- **A car's `tokenHash` is an HMAC of its pseudonym, not of its raw token.** Nothing compares it
  with a value computed elsewhere: card holds match attempts by card token, never by vehicle ID
  ([payment-assurance spec](../specs/payment-assurance.md) §5).
- **A locally administered address keeps no prefix.** Software sets it, often at random, so it
  names no vendor and may not even stay the same for one car.
- **Collisions are possible and harmless at a station's scale.** The digest has 45 bits per vendor
  prefix (50 for local and other addresses). Two cars with one pseudonym would look like one car,
  which becomes likely only past millions of cars under one prefix. Attempt rules read a single
  station's recent attempts.
- **Rotating the pepper changes every pseudonym.** Stored frames keep the old ones, so a car seen
  before and after a rotation looks like two cars. That is the usual price of a keyed pseudonym.
- **Frames stored before this decision aren't rewritten.** No deployment has received a vehicle ID:
  no simulated driver or source sends one yet.
- **Card UIDs stay in stored frames as received.** They are personal data too (Recital 30 names
  RFID tags). Pseudonymising them would change every card token's hash, and card holds match
  attempts by that hash, so it needs a decision of its own (threat model).

## Alternatives considered

- **Keep frames as received and delete them after N days** (a retention policy on the hypertable).
  It is simple, but frames are the evidence behind reports that cover a year: NEVI uptime is an
  annual average. Deleting them would remove that evidence, and keeping a car's address for N days
  still keeps what nothing uses.
- **Keep frames as received and pseudonymise after N days with a job.** It keeps the address for N
  days with no use for it. It needs a job, and a replay before and after the job would differ
  unless the token's hash were carried.
- **Pseudonymise in the gateway, before the WAL and Kafka.** That removes the 30-day copy too. But
  it puts payload parsing and the pepper in the charging path, which ADR 0001 keeps to relaying
  bytes. Revisit with the gateway work in M4 if the transit copy matters.
- **Keep only the prefix.** That loses *the same car again*, which retries and cohorts need.
- **Encrypt the address, reversibly.** The platform never needs it back: the CSMS authorises.
