# 0022 · Diagnostics waits for a session's supply verdict, and a late verdict reclassifies

- Status: Accepted · 2026-12-24
- Extends ADR 0020 (failure cases in a per-station aggregate) and carries out decision 3 of ADR 0021

## Context

ADR 0021 put charger-health's verdict on each session's supply on `signals.v1`, one per transaction
end, and decided that diagnostics would read it. A driver turned away by a drained site is the case
it exists for: OCPP 2.0.1 reports `SuspendedEVSE`, which attribution/v1 reads as the charger holding
energy back, and OCPP 1.6 reports nothing at all. On the simulated `power-limited` scenario v1 blames
the charger for 21.1% of the true Power failures and answers Unknown for most of the rest.

`signals.v1` is a third topic. Nothing orders it against `charger-events.v1` and `attempts.v1`: the
verdict, the transaction end it judges and the failed attempt can reach diagnostics in any order.
Four questions had to be settled:

1. How is a verdict matched to an attempt?
2. How long does a failed attempt wait for its verdict, and what happens if it never comes?
3. How does the final answer stay independent of topic order?
4. What does the rule that reads it decide, and where does it sit?

## Decision

1. **A third input of `StationDiagnosis`.** `signals.v1` is keyed by `chargerId` like the other two.
   The `csp-diagnostics` consumer group reads all three topics with the range assignor, so one
   consumer owns a station on all of them, and the pipeline refuses to start unless their partition
   counts are equal. Signals are deduplicated on their per-station `seq`.
2. **Matched by the transaction end's seq.** A verdict carries `sourceSeq`, the seq of the
   `TransactionEnded` it judges on `charger-events.v1`. A verdict counts for a case exactly when that
   transaction end counts for the case's window (attribution spec §2 and §4). It is never matched by
   the transaction's ID, and never by when it arrived.
3. **Wait, then decide with what is at hand.** Once its window is complete, an attempt whose window
   holds a transaction end waits for that end's verdict until charger time passes the window by
   `supplyWaitMs`, 10 minutes. Then it is decided without the verdict, which gives v1's answer. A
   flush decides at once.
4. **A late verdict reclassifies, and a case waiting for one keeps its window.** A case decided
   without its verdict lists the ends it waits for. Each verdict's arrival re-runs the rules on that
   case. A different answer appends a revision; the same answer emits nothing. Until its verdicts
   arrive, the case's window is never pruned, up to the 30-day hard cap. Past the cap the case stops
   waiting, and a verdict that comes later counts for nothing. That is decided by charger time, not
   by when evidence is next pruned.
5. **`attribution/v2`: v1 plus one pattern rule.** `power.supply-exhausted`, confidence `pattern`,
   answers Power with `CheckSiteSupply` when a verdict on the attempt's own transaction is
   `Exhausted`, the failure is `NoEnergyDelivered`, and nothing on the car's side explains it. It
   sits after the rules that read fault codes, stop reasons and restarts, because a pattern is weaker
   than any of them, and any sign from the car stops it. It sits before the charger's own suspension, because that suspension is what a
   drained site looks like from the charger. v1 stays in the code, unchanged, so the change can be
   measured against it.

## Alternatives considered

- **Wait for the verdict indefinitely.** Every transaction end gets exactly one verdict, so the wait
  would always end, but only while charger-health is up. An outage of charger-health would stop
  diagnostics answering every failure that reached a transaction: one context's outage would become
  another's.
- **A wait measured in wall-clock time.** The domain has no clock, and the answer would depend on
  how fast the pipeline ran. Charger time is what the rest of the aggregate already uses.
- **A wait measured by the attempts topic's progress.** charging-sessions and charger-health read
  the same events, so the attempts topic running far ahead would mean charger-health is behind. But
  a station with no further attempts would wait until its next driver.
- **Match on the transaction's ID.** OCPP 1.6 transaction IDs are assigned by the CSMS and can
  repeat after it restarts. The end's seq is unique per station.
- **Drop a verdict that comes after the case is decided.** Simpler state, but the answer would then
  depend on which topic was ahead.
- **Answer Unknown while the verdict is missing.** It hides less, but a charger-health outage would
  turn direct answers (a charger fault code, a power stop reason) into Unknowns until the verdict
  came. v1's answer, followed by a revision, keeps them.

## Consequences

- **In production** charger time runs with the wall clock and the outbox relay's latency is well
  under a second, so a verdict arrives long before the wait runs out. A charger-health outage longer
  than 10 minutes gives v1's answer first and the pattern's answer as revision 2.
- **In the compressed CI replays** (14 days in about 35 seconds) the wait is usually exceeded
  before the verdict arrives, so cases are decided without it and the verdict follows. No answer
  changes there, because every verdict on the baseline and smoke scenarios is `Full`, so live still
  equals replay, revisions included.
- **The final answer does not depend on topic order.** A property test plays a station's three
  streams in random interleavings, late facts and late verdicts included, and the final answers
  agree. On `power-limited`, delivering every verdict after every attempt turns each pattern answer
  into a revision 2 and gives the same final answers.
- **State.** Verdicts are kept with the facts of their transaction's end: at most 26 per station on
  the simulated scenarios. A consumer catching up (every charger event first) holds at most 153 KB
  at a station (`power-limited`); with every verdict after every attempt, up to 39 cases wait at
  once. Both stay within the hard cap.
- **Existing rows.** A `StationDiagnosis` saved before this change has no supply fields. It loads as
  having applied no signal, holding no verdict and waiting for none (a Postgres test).
- **History is not rewritten.** Cases decided by v1 keep `attribution/v1`. New cases and new
  revisions record `attribution/v2`.
- **Measured** (offline, simulated, `power-limited`): Power recall 49.7% to 100%, Power blamed on the
  charger 21.1% to 0%, and 74 of 74 pattern answers right. `mixed-faults` and `baseline` give the
  same answers, revisions and evidence under both policies (attribution spec §9).
