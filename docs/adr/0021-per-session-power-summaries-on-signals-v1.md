# 0021 · Power signals: one summary per session, from charger-health, on `signals.v1`

- Status: Accepted · 2026-12-24

## Context

A site that runs out of power often raises no fault. A charger behind an on-site battery offers less
and less as sessions follow each other, then nothing; OCPP 2.0.1 reports `SuspendedEVSE`, OCPP 1.6
a session that delivered nothing. attribution/v1 reads each failed attempt alone, so on the
simulated `power-limited` scenario it blames the charger for 21.1% of the true Power failures
(the design doc's limit is 2%) and answers Unknown for most of the rest.

Deciding that a site was drained needs the station's history across sessions: the most it has ever
offered, and how its offer fell over back-to-back sessions. The context map gives power quality to
charger-health, and attribution to diagnostics. Three questions had to be settled:

1. Who decides the supply verdict, and from what evidence?
2. What is published, and at what grain?
3. How does diagnostics use it without depending on topic timing?

## Decision

1. **charger-health decides, from power offered.** A new aggregate, `StationPower`, one per station,
   reads `Power.Offered` from `charger-events.v1` and never the power drawn, which the car decides.
   Its verdicts and thresholds are a versioned policy, `power/v1`
   ([power-signals spec](../specs/power-signals.md)). It is separate from `StationHealth`: it reads
   other events, keeps other state and runs as its own consumer group (`csp-charger-health-power`),
   so either can be replayed or changed alone.
2. **One summary per transaction end, on `signals.v1`.** `SessionPowerSummarised` carries the
   verdict, the numbers behind it, the evidence seqs and the policy version, keyed by `chargerId`,
   published through charger-health's outbox. Every `TransactionEnded` gets exactly one summary,
   `Unknown` included, so a consumer waiting for one is never left waiting.
3. **Diagnostics waits for the summary of the attempt's own transaction (slice 4d).** `signals.v1`
   becomes a third input of `StationDiagnosis`, co-partitioned with `charger-events.v1` and
   `attempts.v1` (ADR 0020). A failed attempt whose transaction has ended is classified only once
   its summary has arrived, or after a fallback, so the answer never depends on which topic was
   ahead. The rule that uses it is a pattern rule in a new attribution policy, `attribution/v2`.

This pull request (slice 4c) ships decisions 1 and 2, measured end to end. Decision 3 is the next
pull request; until then nothing consumes `signals.v1` but the read model.

## Alternatives considered

- **Diagnostics reads `Power.Offered` itself.** It already reads `charger-events.v1`. But the verdict
  needs the station's reference and chain across sessions, which would put a second model inside
  `StationDiagnosis` and make it larger for every station. Recovery (M3) and the dashboards need the
  same verdict, and would each rebuild it.
- **Publish the readings, let consumers judge.** The readings are already on `charger-events.v1`.
  A published verdict with a policy version is a fact every consumer reads the same way.
- **Station-level events when a site starts and stops being drained.** Fewer events, but a consumer
  would have to line time ranges up with attempts, and "stopped" needs a timeout. A summary per
  transaction lines up with an attempt by its `transactionRef`, and its volume is bounded by the
  transactions.
- **Judge from the power drawn.** A car that is nearly full, cold or small draws little at a site
  that could give it everything, so a slow car would read as a weak site.

## Consequences

- `signals.v1` joins the contract baseline, FULL_TRANSITIVE compatible like every other topic, with
  30 days' retention. `charger-events.v1` gains an optional `powerOfferedW`; older events stay valid.
- charger-health gets two tables (`health.station_power`, `health.session_power`) and an outbox
  (`health.outbox`), migrations `0004_station_power` and `0005_outbox`, and the pipeline a fourth
  outbox relay.
- Small state: on the simulated scenarios a station's `StationPower` is at most 1.5 KB of JSON, with
  at most one open transaction and a chain of at most 8 sessions (the policy keeps 10).
- One event per transaction: 2,219 summaries for 20 chargers over 14 days on `power-limited`.
- The live run is checked against the offline replay summary by summary
  (`scenarios/src/cli/verify.ts`), and the verdicts against the simulator's batteries
  (`scenarios/src/cli/accuracy.ts`), which fails on any drained-battery verdict at a site without
  one.
- Diagnostics will wait for a summary only for attempts whose transaction ended, which is when the
  summary is published, so the extra wait is the relay's latency.
