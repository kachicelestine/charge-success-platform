# Mapping spec: fault codes to ChargeX MREC

- Status: **v1, in force; partly unverified** · 2026-12-23
- Code: [`mrec.ts`](../../modules/diagnostics/src/domain/mrec.ts)
- Owner: `diagnostics` (core domain)
- Used by: [fault-attribution spec](fault-attribution.md), rules 5, 8, 10 and 10a, in `attribution/v1` and `attribution/v2` alike
- Held to the code by: [`mrec.test.ts`](../../modules/diagnostics/test/domain/mrec.test.ts), which reads the tables in §2 and §3 from this file and fails if the code's tables differ from them

ChargeX's Minimum Required Error Codes (MREC) are a common list of charger error codes, published
by Idaho National Laboratory for the ChargeX consortium. Chargers carry them in OCPP 1.6
`StatusNotification.vendorErrorCode` or a 2.0.1 `NotifyEvent` tech code. Every failure case reports
an MREC code where one applies, or none with the reason: `NoCodeForCause` (MREC has no code for
it), `CodeNotInMrec` (the charger's code has no MREC equivalent) or `NoFaultReported`.

**What was checked, and what wasn't.** INL's MREC page rendered with an empty body over the
DevTools Protocol on 2026-12-23, and its PDF can't be read that way. The code names below match the
list as seen in search-result excerpts of INL's page and of an open-source charger stack's MREC
error definitions, not the documents themselves. The **domain** column is this project's reading,
not INL's. Items marked *unverified* wait for a read of INL's published table (§4).

## 1. How a code is read

1. An MREC code (`CX` and three digits) in the vendor or tech code wins over the OCPP code, because
   it is the more specific.
2. Otherwise the OCPP error code is looked up (§3).
3. A code in neither table is *unrecognised*: the answer is Unknown, `UnrecognisedFaultCode`.
4. A code whose domain is empty blames no single side: the answer is Unknown,
   `FaultCodeEitherSide`, and the case still reports the code.

## 2. MREC codes recognised by v1

| Code | Name | Domain in v1 | Why | Status |
|---|---|---|---|---|
| CX001 | ConnectorLockFailure | Charger | OCPP's `ConnectorLockFailure` is the charger's own lock | *unverified*: one excerpt describes the failure on the vehicle side. If INL's table says so, the next policy version moves it to either side |
| CX002 | GroundFailure | either side | The car's insulation or the charger's can fault | name only |
| CX003 | HighTemperature | Charger | OCPP: the temperature inside the charger is too high | name only |
| CX005 | OverVoltage | Power | The supply voltage is out of range | name only |
| CX006 | UnderVoltage | Power | The supply voltage sagged | *unverified*: one excerpt describes the voltage to the vehicle dropping, which could be the charger's output. If so, the next policy version reconsiders |
| CX007 | WeakSignal | either side | The charger's wireless link is weak: the site's coverage or the modem | name only |
| CX008 | EmergencyStop | nobody | Someone pressed the stop | name only |
| CX009 | AuthorizationTimeout | nobody | Excerpts describe a driver who doesn't authorize in time after plugging in | *unverified*; see §2.1 |
| CX010 | InvalidVehicleMode | either side | | name only |
| CX013 | NoInternet | either side | The site's network or the charger's modem | name only |
| CX014 | PilotFault | either side | The control pilot can fault on either end of the cable | name only |
| CX015 | PowerLoss | Power | The supply was cut | name only |
| CX020 | PartialInsertion | nobody | The plug isn't fully in: the driver | name only |
| CX022 | ResistanceFault | either side | | name only |

An MREC code not in this table (for example CX004) is reported as the code, with an empty domain:
the answer is Unknown, `FaultCodeEitherSide`.

### 2.1 An authorization that never comes back is not CX009

The simulator's `authTimeout` is a CSMS that never answers `Authorize`. Two excerpts (INL's list and
an open-source charger stack's MREC definitions) describe CX009 as a driver who doesn't present
authorization in time after plugging in. That's a different cause. So:
- rule 2 (authorization unanswered) reports **no code**, `NoCodeForCause`;
- the `authTimeout` label's MREC code changed from CX009 to none (the
  [ground-truth spec](ground-truth.md) §2). The label was written before this check.

If INL's table says CX009 covers a backend timeout too, rule 2 reports CX009 in the next policy version.

### 2.2 A drained site has no code

`attribution/v2` reads the tables above unchanged. Its one new rule, `power.supply-exhausted`
(rule 11a), answers Power from charger-health's supply verdict, not from a fault code: the charger
reported nothing wrong. It reports **no code**, `NoCodeForCause`. MREC lists faults a charger
reports; a site battery that ran out isn't one.

## 3. OCPP error codes

1.6 `ChargePointErrorCode` values, also sent as the value of a 2.0.1 problem:

| OCPP code | MREC | Domain in v1 |
|---|---|---|
| `ConnectorLockFailure` | CX001 | Charger (*unverified*, as CX001) |
| `GroundFailure` | CX002 | either side |
| `HighTemperature` | CX003 | Charger |
| `OverVoltage` | CX005 | Power |
| `UnderVoltage` | CX006 | Power (*unverified*, as CX006) |
| `WeakSignal` | CX007 | either side |
| `EVCommunicationError` | none | either side |
| `OverCurrentFailure` | none | either side: the car drew too much, or the charger measured wrong |
| `InternalError`, `PowerMeterFailure`, `PowerSwitchFailure`, `ReaderFailure`, `ResetFailure` | none | Charger |

`NoError` is no fault. The 1.6 list's other two values, `LocalListConflict` and `OtherError`, and
any value outside the list are unrecognised: Unknown, `UnrecognisedFaultCode`. `OtherError` with an MREC vendor code is read by the MREC code (§1).

## 4. Still to check

Against INL's published MREC table, when it can be read:
1. CX001: who the lock failure belongs to.
2. CX006: the supply's voltage or the charger's output.
3. CX009: whether a backend timeout is included.
4. The names of every code above, and whether INL assigns a responsible party per code.
5. Eight codes EVerest's simulated hardware can raise and its OCPP 2.0.1 module reports, which v1
   doesn't recognise: CX004, CX017, CX018, CX019 and CX023 to CX026 (by EVerest's names: over-current,
   contactor fault, two cable over-temperatures, proximity fault, connector voltage high, broken
   latch, cut cable). Until INL's table confirms them, each is answered as above: the code, an empty
   domain, Unknown. Found while building the real charger stack (ADR 0024).

A change is a new policy version (the next after `attribution/v2`), a new revision of this spec, and an update to
the labels where they cite a code.

## 5. Sources

- INL, ChargeX MREC page: https://inl.gov/chargex/mrec/ (rendered empty over the DevTools Protocol,
  2026-12-23; seen through search excerpts)
- INL, ChargeX MREC Rev 5 (12 Sept 2023), PDF:
  https://inl.gov/content/uploads/2023/07/ChargeX_MREC_Rev5_09.12.23.pdf (not read)
- OSTI record 2369573: https://www.osti.gov/biblio/2369573 (not read)
- EVerest error definitions (open-source charger stack), MREC entries:
  https://www.mintlify.com/EVerest/everest-core/api-reference/errors (seen through search excerpts,
  2026-12-23)
- EVerest everest-core 2025.6.0, `modules/simulation/YetiSimulator` (the errors it raises) and
  `modules/OCPP201/error_handling.hpp` (the MREC codes it reports in `techCode`), read through the
  GitHub API, 2026-12-25
- OCPP 1.6 `ChargePointErrorCode`: the OCA 1.6 JSON schema for `StatusNotification`, as checked in
  the [ground-truth spec](ground-truth.md) §7
