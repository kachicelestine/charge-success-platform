# 0023 · NEVI exclusions: outage segments from charger-health, joined to failure cases at query time

- Status: Accepted · 2026-12-24
- Carries out design doc 0002 §6 (the `us-nevi-680.116@v1` pack); amends the nevi-uptime spec §4

## Context

23 CFR 680.116(b) lets an operator subtract an outage from a port's downtime when it falls in a
permitted category (utility interruption, vehicle fault, scheduled maintenance, vandalism, natural
disaster, hours outside operation) and the operator can show the port would otherwise have worked.
Until now every exclusion was 0: charger-health measures uptime and leaves assigning categories to
compliance, which had no NEVI pack.

Design doc 0002 §6 decided which categories charger data can evidence: a utility interruption from a
`direct` Power answer and a vehicle fault from a `direct` Vehicle answer, each linked to its evidence
bundle. The other four need operator records the platform doesn't ingest, so those outages stay
counted. Four questions were left:

1. What is the outage a failure case can explain, and who records it?
2. How is an outage matched to a failure case, given that the event that took a port down is not
   always in the case's evidence? (A power cut shows as a dropped connection, which diagnostics
   doesn't keep as a fact; the evidence is the boot and stop reasons after the charger returns.)
3. What shows the port would otherwise have worked?
4. Is an exclusion stored, or computed when a report asks for it?

## Decision

1. **Outage segments, a charger-health read model.** A segment is a maximal interval in which one
   port is in one outage state, `Down` or `Offline`, with the seq and instant that opened and closed
   it, the states the port came from and went to next, and whether the whole station caused it (the
   connection dropped, or EVSE 0 reported `Faulted` or `Unavailable`). `StationHealth` already
   derives every port state change; its `PortStateChanged` event now carries the seq and the
   station-wide flag, and the health store writes segments in the same transaction as the aggregate
   and the daily accruals. The segments are on the same clock as the accruals, so a segment's
   milliseconds are exactly the outage time the uptime figure counted for it.
2. **Matched by place and time.** A failure case is about a segment when it is at the same charger,
   on the same port or the segment is station-wide, and the segment started between the attempt's
   start and its decision, inclusive. A segment is excluded only when every case about it is `direct`
   and in the same excludable domain: Power gives `UtilityInterruption`, Vehicle gives
   `VehicleFault`. Any other case about it (Charger, Service, Unknown, a `pattern` answer, or the other
   excludable domain) is conflicting evidence, and the segment stays counted.
3. **The port came back by itself.** A segment is excluded only when it is the whole outage: the port
   came to it from no other outage state and went straight from it to `Up`. A power cut that leaves
   the charger faulted after it reboots is two segments; the first isn't followed by `Up` and the
   second follows another outage, so neither is excluded, because nothing shows the port would have
   worked once the power returned. An outage still open at the end of the data is never excluded.
4. **Computed at query time, in compliance.** The pack `us-nevi-680.116@v1` is a pure function of the
   window, each port's time, the segments and the failure cases. Compliance reads charger-health and
   diagnostics through their public queries as a Conformist, with mirror types, and stores nothing.
   Port time and segments come from one snapshot, so the two always agree.
   A reclassification in diagnostics changes the report the next time it is asked for, which is what
   an evidence-backed exclusion should do. The `OutageRecord` aggregate planned for compliance isn't
   needed: compliance decides nothing over time, so there is no state to guard.

## Consequences

- Reported uptime (charger-health, `/v1/fleet/summary`) stays the unexcluded figure, the conservative
  one. The NEVI report shows both, with each exclusion's category, minutes, segment seqs and the
  failure case behind it (attempt, rule, MREC code, policy version, revision, evidence).
- An interruption with no driver mid-session has no failure case and stays counted, even when the
  charger's boot reason says the power was cut. Diagnosing station outages on their own, without an
  attempt, is a later step.
- Matching by time can only explain a segment that starts during an attempt. A fault that takes a
  port down a few seconds after the attempt was decided stays counted.
- Two more charger-health tables (`health.outage_segments` and `health.outage_segment_marks`,
  migration 0006) and a query. Rows are never updated except to close a segment.
- Two releases can share the database during a rolling deploy or a rollback, and an older one saves
  the aggregate without segments. Each write records the aggregate seq its segments reach, per
  charger; when the aggregate has moved past that mark, the charger's open segments are dropped
  before new ones are written, so a stale one can neither block the next nor be closed across up time.
  The outage under way at that moment stays counted, the conservative way.
- A report is only as current as diagnostics: it joins the failure cases decided so far, so one asked
  for while diagnostics is behind can count an outage that a later report excludes.
- A report loads its range's segments and failure cases into memory and matches each segment against
  its own charger's cases. The read-only, local API bounds that with its 400-day range guard and its
  refusal of one million or more failed attempts; a hosted API needs a segment cap as well.
- No backfill: segments exist from migration 0006 on. Outage time before it, and an outage already
  under way when it runs, stays counted in µ with no segment to explain it, so a report over that
  time has no exclusions. That errs the conservative way.
- The excluded milliseconds of a port never exceed its outage milliseconds, and exclusions never
  overlap (property tests).
- Graded against the simulator, which records each fault it plays: on mixed-faults (40 chargers, 14
  days) all 519 exclusions are outages that began during a power fault, and every outage a power or
  vehicle fault began during a failed attempt is excluded; on power-limited, 105 of 105. The accuracy
  CLI fails when an exclusion's outage didn't begin during a fault of the side its category names.
  No simulated vehicle fault takes a port down, so vehicle-fault exclusions are 0 there: the rule is
  tested by unit tests, not yet by a scenario.

## Alternatives rejected

- **Match by evidence identity** (the event that opened the segment is in the case's evidence): exact
  where it works, but a power cut opens its segment with a dropped connection, which no failure case
  holds, so the most common utility interruption could never be excluded.
- **A stored `OutageRecord` aggregate in compliance**, consuming outage and failure events: a second
  copy of facts two contexts already own, with its own ordering problem across two topics, for a
  decision that is a pure function of them.
- **Exclusions written back to charger-health's `excluded_ms`**: puts a regulatory rule inside the
  context that measures time, and would have to be rewritten on every reclassification.
