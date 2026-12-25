# 0024 · A real charger stack in CI: EVerest behind the gateway, CitrineOS as the CSMS

- Status: Accepted · 2026-12-25
- Carries out design doc 0002 §4.4 (safeguard 4) and slice 6

## Context

Every result so far comes from our own simulator, and the simulator and the attribution rules have
the same author. Design doc 0002 §4.4 names the safeguard: real charger software behind the gateway,
with a real CSMS in front, as a CI job, where faults injected on the charger's side must be
attributed correctly. The same job turns "works with any CSMS" from a claim into a test.

Facts that shape the choice (read 2026-12-25 from the projects' repositories and registries):

- **EVerest** (Linux Foundation Energy, Apache-2.0) is open-source charger software. Its demo images
  run it as software-in-the-loop: the charger stack with simulated hardware (`YetiSimulator`) and a
  simulated car (`EvManager`), driven over MQTT. The images are published from everest-core releases
  about a year behind the current one (2025.6 and 2025.10, against everest-core 2026.10.1), and the
  charger image is about 4 GB compressed.
- The simulated hardware raises the ChargeX MREC errors on request
  (`everest_external/nodered/<connector>/carsim/error`), and EVerest's OCPP 2.x module reports them
  as `NotifyEvent` with the MREC code in `techCode` (`CX006` for under-voltage), plus `Faulted` when
  the EVSE becomes inoperative. Our ingestion already maps that to a fault with its code.
- **CitrineOS** (Linux Foundation Energy, Apache-2.0) v2.1.0 (2026-10-21) is the current release. It
  ships its own EVerest harness, pinned to the `2025.6.1-dt-esdp` demo images, and opens a websocket
  server on 8081 that commissions unknown stations on connect (security profile 0, for testing only).
  The EVerest demo repository's own CitrineOS harness pins v1.8.0 (2025-10-14) and clones its source
  at run time to copy configuration.

## Decision

1. **EVerest → gateway → CitrineOS, over the OCPP version they negotiate.** The charger's CSMS URL is
   the gateway; the gateway's upstream is CitrineOS's port 8081. The gateway and the pipeline are
   unchanged: the job is the proof that they work with charger software and a CSMS we didn't write.
   The gateway lets the CSMS choose among the subprotocols the charger offers (ADR 0001), so the
   version is theirs, not ours.
2. **CitrineOS v2.1.0 with the EVerest images its own harness uses** (`2025.6.1-dt-esdp`), both
   pinned by digest. The current CitrineOS release, paired the way its maintainers test it; no
   source clone at run time, and no station seeding thanks to auto-commissioning. One RFID token is
   seeded into CitrineOS's `Authorizations` table: the public demo value `DEADBEEF`.
3. **Only what the job needs.** CitrineOS's server, RabbitMQ and PostGIS; no Hasura, operator UI,
   OCPI server or Node-RED. CitrineOS's certificate authorities stay off, so the job calls no outside
   PKI: the car charges with an RFID token over IEC 61851, not Plug & Charge. One EVSE.
4. **A CI job, opt-in locally.** `infra/compose/real-charger.yaml` adds the stack to the core
   services under its own Compose project with no host ports, so it can't touch the main stack; it is
   never part of `docker compose up`. CI's hosted runner pulls the 4 GB image in a minute or two; a
   laptop pulls it once, by choice.
5. **Faults through EVerest's own interfaces, answers fixed now.** The job drives the simulated car
   and hardware over MQTT and holds the labels of what it injected; the pipeline sees only OCPP.
   Expected answers, set before measuring:

   | Scenario | Injected | Expected answer |
   |---|---|---|
   | Clean | 170 s at 16 A on three phases, an accepted token | the attempt succeeds |
   | Refused token | a well-formed token CitrineOS doesn't know | Service, `service.authorization-refused` |
   | Under-voltage | `MREC6UnderVoltage` 15 s into charging, cleared 15 s later | Power, `power.fault-code`, `CX006` |
   | Pilot fault | `MREC14PilotFault` 15 s into charging, cleared 15 s later | Unknown, `unknown.fault-code`, `CX014`: the code names neither side |
   | Over-temperature derate | `MREC3HighTemperature` 20 s into a 170 s session, cleared at 60 s | the attempt succeeds: EVerest derates and keeps charging, and lower power is not a failed attempt |

   Two exploratory runs, before any grading, changed the plan, not the answers' logic. CitrineOS
   rejects an ISO 14443 token that isn't 8 or 14 hex digits with a CALLERROR (a protocol error, which
   the pipeline correctly calls `service.authorization-unanswered`), so the refused token is a
   well-formed one. EVerest's high-temperature error derates instead of faulting the EVSE, so that
   scenario expects a success where the first draft expected a Charger failure.
6. **Live equals replay, and a golden trace.** After grading, the driver replays the evidence the
   pipeline stored through the in-memory pipeline, which must give the same attempts and answers,
   and writes the run as a trace: the stored records and when each scenario played. One trace is
   committed under `scenarios/test/fixtures/`, and a unit test replays and grades it on every change,
   without Docker.

## Result

Three graded runs on 2026-12-25 (CI runs 51693409185, 51696639805 and 51699033083) got all five
answers above, every time. In the last, whose trace is committed, the clean charge delivered 503 Wh
and the derated one 470 Wh (across the three runs, 381 to 503 Wh, with EVerest's timing); the
refused token failed `AuthorizationRejected`; the under-voltage and the pilot fault each failed
`ConnectorFaulted` with their codes. 120 frames crossed the gateway over one connection, and
replaying the 121 records the pipeline stored gave the same 5 attempts and 3 failure answers as the
live stack. The job takes 14 minutes: about 3 to pull, build and start, 10 to play the scenarios in
real time, and 1 to tear down.

The charger and the CSMS negotiated OCPP 2.1, not the 2.0.1 this ADR first assumed: EVerest's OCPP
module offers both, and CitrineOS chose 2.1. Ingestion reads 2.1 with its 2.0.1 translator, since
2.1 is a superset for every message it reads, and every answer came out right, so the job also
covers the 2.1 path.

It found two faults of our own. The pipeline reads its new topics' partition counts right after
creating them, and the broker acknowledged the creation before its metadata showed two of them, so
the pipeline exited on boot; `ensureTopics` now returns only once the broker shows every topic it
created, with a leader for every partition. And a trace showed the charger's first connection
closing with 1012: the run script's `run --build` rebuilt images that compose then took as changed,
so it recreated the gateway under the charger. The script now builds everything first.

Removing EVerest's fault reports from the recorded trace shows what the answers rest on: the same
replay then blames the car for both faults (`vehicle.suspended-ev`), because EVerest reports the car
as `SuspendedEV` when its own EVSE faults. A charger that faults without a code would have its fault
put on the car. That is recorded in the fault-attribution spec (§7) for the next policy version; the
expected answers here stay as they are.

## Consequences

- The job measures the gateway and pipeline against charger software and a CSMS written by others.
  What it finds is reported as found, and a mismatch is fixed in our code or recorded, never tuned
  away by changing the expected answers above.
- The EVerest images lag everest-core by about a year. Building everest-core from source would take
  hours of CPU per change; the published images are the honest choice until they move.
- Auto-commissioning and security profile 0 are test-only, as CitrineOS warns. Security profiles are
  M4's job, with their own threat model.
- No vehicle-side fault here: EVerest's MREC list names none that is the car's alone, so the Vehicle
  domain stays measured on our simulator.
- No charger-side failure either, yet. The one charger code both EVerest's simulator and our MREC
  table know, high temperature, derates rather than stops; the simulator builds connector-lock and
  RCD errors without raising them; and EVerest reports eight codes our table doesn't hold (`CX004`,
  `CX017`, `CX018`, `CX019`, `CX023` to `CX026`), which the pipeline would answer as an unrecognised
  code. Checking those against the ChargeX list, and mapping the ones it defines, is the next step for
  the MREC mapping spec; until then the Charger domain is measured on our simulator.
- Each CI run takes about 15 minutes and pulls about 4.3 GiB. The committed trace is refreshed by
  hand from the job's artifact when the images or the plan change, so the unit tests always replay
  frames from the pinned stack.

## Alternatives rejected

- **CitrineOS v1.8.0, as the EVerest demo pairs it**: an older release, set up by cloning its source
  at run time and seeding the station through GraphQL.
- **Our stub CSMS behind the gateway**: tests nothing the e2e job doesn't already.
- **Building EVerest from source at the current release**: hours of build per change on a 4-core
  runner, for no difference the job needs.
