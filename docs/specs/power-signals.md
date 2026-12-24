# Power signals spec: could the site give this session power?

- Status: **v1, in force** · 2026-12-24
- Policy: `power/v1`
- Code: [`station-power.ts`](../../modules/charger-health/src/domain/station-power.ts) (the
  aggregate, the policy and the verdicts),
  [`power-contract-mapper.ts`](../../modules/charger-health/src/adapters/outbound/power-contract-mapper.ts)
  (`signals.v1`)
- Owner: `charger-health` (core domain)
- Contract: `signals.v1`, event `SessionPowerSummarised`
  ([schema](../../packages/event-contracts/src/schemas/signals.v1.ts))
- Design: [design doc 0002](../design/0002-m2-why-charging-fails.md) §4.2 · decision: ADR 0021

This document is the contract for what a supply verdict means in `signals.v1`. Code that disagrees
with it is a bug. Changing a threshold means a new policy version and a new revision of this
document: every summary records the `policyVersion` that decided it.

## 1. The question

Power is one of the four fault domains, and until this spec the only Power evidence was a fault the
charger reported: `PowerLoss`, `UnderVoltage`. Some power failures raise no fault at all. A charger
behind an on-site battery, on a grid connection too small for it, offers less and less as sessions
follow each other, and then nothing. OCPP 2.0.1 reports that as `SuspendedEVSE` (the charger is
holding energy back), and OCPP 1.6 as a session that delivered nothing. Read alone, each failure
looks like the charger's fault, or like nobody's.

charger-health answers, for every transaction that ends: **how much power could the site offer this
session, and had back-to-back sessions drained it?** One summary per transaction, on `signals.v1`.

## 2. The evidence: power offered, never power drawn

The verdict reads the **`Power.Offered`** measurand of `MeterValues` (OCPP 1.6 and 2.0.1): the most
the charger offered the car at that moment. It totals all phases; a reading for one phase is
skipped. The anti-corruption layer reads it in base units (`kW` scaled to W; 2.0.1's
`unitOfMeasure.multiplier` applied) onto `MeterSampled.powerOfferedW` in `charger-events.v1`.

It never reads the power drawn (`Power.Active.Import`). The car decides how much it draws: a car
whose battery is nearly full, cold or small draws little at a site that could give it everything.
The power drawn is reported in each summary (`meanDrawnW`) but decides nothing.

A charger that never sends `Power.Offered` gets `Unknown` for every session. The field is optional
in `charger-events.v1`, so older events stay valid.

## 3. The verdicts (`power/v1`)

### 3.1 The numbers each verdict compares

- **Reference**: the most this station has offered in any reading, in W. It only grows. A station
  with no `Power.Offered` reading yet has no reference.
- **Session offer**: the session's **lowest** `Power.Offered` reading. A depleting site shows at
  its lowest point, which an average would hide.
- **Chain**: back-to-back sessions. An ended session joins the station's chain if it started no
  more than `chainGapMs` after the previous chain link ended; otherwise it starts a new chain.
  Sessions on different EVSEs share one chain, because they share the station's supply. A session
  that ended with no `Power.Offered` reading breaks the chain, and so does the end of a transaction
  the station never saw: nothing says the offer kept falling through it.
  At most `maxChain` links are kept.
- **Fall**: the longest run of links ending with this session in which each link's offer is no
  more than the previous link's offer plus `toleranceShare × reference`.

### 3.2 The verdict

| Verdict | When |
|---|---|
| `Exhausted` | Depleting (below), and the session offer ≤ `exhaustedShare × reference`: nothing left to offer |
| `Depleting` | The fall has at least `minChain` links, the session offer ≤ `depletedShare × reference`, and the offer has dropped by at least `dropShare × reference` since the fall began |
| `Full` | Not depleting, and the session offer ≥ `fullShare × reference` |
| `Limited` | Not depleting, and less than that. Nothing says why: heat, a site cap, a module, a charging profile |
| `Unknown` | The session had no `Power.Offered` reading (a transaction seen only at its end has none), or there is no reference |

| Policy value | `power/v1` |
|---|---|
| `fullShare` | 0.9 |
| `chainGapMs` | 15 minutes |
| `minChain` | 3 sessions, this one included |
| `depletedShare` | 0.5 |
| `dropShare` | 0.25 |
| `exhaustedShare` | 0.1 |
| `toleranceShare` | 0.05 |
| `maxChain` | 10 links |
| `openTimeoutMs` | 2 days: a transaction with no reading and no end for that long is dropped (its charger lost it) |

### 3.3 Evidence

Each summary lists the charger-event seqs its verdict rests on, never empty:

- Depleting or Exhausted: every fall link's lowest reading and its transaction end.
- Otherwise: the session's lowest reading and its transaction end.
- Unknown: the transaction end, and the session's lowest reading if it had one.

## 4. The contract: `signals.v1`

- One `SessionPowerSummarised` per `TransactionEnded` in `charger-events.v1`. A transaction whose
  start was missed but whose readings arrived is judged like any other, with `startedAt` set to its
  first reading. One seen only at its end is `Unknown` with `startedAt: null`.
- Key `chargerId`. Event ID `${chargerId}:power:${seq}`; `seq` counts the station's summaries
  from 1 with no gaps, so a consumer deduplicates on it.
- `session.sourceSeq` is the transaction end's seq in `charger-events.v1`, so a consumer of both
  topics can line a summary up with the events behind it.
- A summary is a fact once published. A later reading never changes it.
- Fields: `transactionRef`, `evseId`, `startedAt`, `endedAt`, `supply`, `lowestOfferedW`,
  `meanOfferedW`, `meanDrawnW`, `referenceW`, `chain`, `evidence.chargerEventSeqs`, `sourceSeq`,
  `policyVersion`. `supply` is an extensible enum: a consumer treats an unknown value as `Unknown`.
- Written to charger-health's transactional outbox in the same transaction as the aggregate and the
  read model (`health.session_power`), so each summary is recorded exactly once. The relay delivers
  at least once: after a crash it can publish a summary again, so a consumer deduplicates on
  `seq` or the event ID (ADR 0006).

## 5. Who reads it

- **The read model** `health.session_power` (one row per summary) serves `powerQueries`: sessions
  by end time and charger, and a summary with counts per verdict and the offered-power ratio (§6).
- **Diagnostics** (`attribution/v2`, ADR 0022). A failed attempt whose own transaction has ended
  waits for that transaction's summary, matched by `sourceSeq`, for up to 10 minutes of charger
  time past its window; a summary that comes later reclassifies it. The pattern rule
  `power.supply-exhausted` (confidence `pattern`) answers Power when the supply was `Exhausted`,
  no energy was delivered and nothing on the car's side explains it
  ([attribution spec](fault-attribution.md) §3, rule 11a).

## 6. The offered-power ratio, and the delivered-power ratio it isn't

The glossary's **delivered-power ratio** compares the power delivered with the lesser of what the
vehicle asked for and what the dispenser is rated for. The vehicle's request travels over ISO 15118
or the CHAdeMO link between the car and the charger. OCPP doesn't carry it, so a platform that
reads OCPP can't compute that ratio.

What OCPP does carry is the offer. The **offered-power ratio** is

```
Σ (meanOfferedW × session duration) / Σ (referenceW × session duration)
```

over the sessions in the period that have both numbers: how much of its best the site offered,
weighted by time. It says whether the site could give power, not whether the car took it. A charger
that sends the car's request in a future OCPP version, or a vendor field, would make the
delivered-power ratio possible; until then this platform reports the offered-power ratio under its
own name.

## 7. The simulator's battery sites (how the verdicts are tested)

The `power-limited` scenario (seed 7, 20 chargers, 14 days, simulated data) puts half its chargers
behind an on-site battery. The numbers are illustrative, not any product's
([`site-battery.ts`](../../scenarios/src/site-battery.ts)):

| | Value |
|---|---|
| Charger rating (offered by every charger at full power) | 50 kW; cars draw up to 48 kW |
| Grid connection refilling the battery | 6 kW, all the time |
| Battery | 8 kWh; full offer at or above 75% charge, falling in a straight line to 10 kW at 25% |
| Below 25% | No new session starts until the battery is back to 50%. A running session keeps 10 kW |
| Queues | On half the days, 3 to 7 drivers arrive 1 to 2 minutes apart, taking the EVSEs in turn. A queue stops at a reported outage; an outage due while a driver is charging starts when that session ends |

A driver who arrives while the battery refuses plays `siteDepleted`: the charger starts the
transaction, reports `SuspendedEVSE` (2.0.1), offers 0 W and delivers nothing. Its hidden label is
Power. It is not an evidence twin of `powerModuleFailure`, which offers its rating and delivers
nothing: the offer tells them apart, in both versions.

Scenarios without power sites draw exactly the random numbers they always did, so their manifests,
attempts and answers are unchanged.

## 8. Measured (offline, simulated)

`node scenarios/src/cli/accuracy.ts <scenario>` grades the summaries against the simulator's truth,
which the pipeline never sees: which chargers have a battery, and which drivers one turned away.

| | `power-limited` (seed 7) | `mixed-faults` (seed 20) | `baseline` (seed 42) |
|---|---|---|---|
| Sessions summarised | 2,219 | 3,039 | 2,920 |
| Battery sites (10 of 20): Full · Limited · Depleting · Exhausted · Unknown | 143 · 777 · 115 · 74 · 0 | — | — |
| Battery sites: offered-power ratio | 76.5% | — | — |
| Grid-only sites: verdicts | 1,110 Full | 3,039 Full | 2,920 Full |
| Grid-only sites: offered-power ratio | 100% | 100% | 100% |
| Drivers a drained battery turned away | 74, all judged `Exhausted` | 0 | 0 |
| Depleting or Exhausted at a site with no battery | **0** | **0** | **0** |

The accuracy CLI fails on any Depleting or Exhausted verdict at a grid-only site.

**What diagnostics does with the verdicts.** On `power-limited`, 147 failed attempts are truly
Power:

| | Answered Power · Charger · Unknown | Power recall | Power blamed on the charger |
|---|---|---|---|
| `attribution/v1` (before: no verdicts) | 73 · 31 · 43 | 49.7% | 21.1% (the design doc's limit is 2%) |
| `attribution/v2` (reads the verdicts) | 147 · 0 · 0 | 100% | 0% |

Under v1 the 31 were drained-battery sessions on OCPP 2.0.1, where `SuspendedEVSE` reads as the
charger holding energy back, and the 43 the same sessions on 1.6. Under v2 all 74 drained-battery
drivers are answered by `power.supply-exhausted`, and the rule answers nothing else.

## 9. Limits

- **A charging profile looks like depletion.** A CSMS that lowers a station's limit session after
  session (smart charging against a site cap) produces a falling chain, and `power/v1` will call it
  Depleting. Telling them apart needs the profile (`SetChargingProfile`), which a later version can
  read from the mirrored frames.
- **A driver who arrives after the chain breaks.** The battery may still refuse a driver who arrives
  more than 15 minutes after the last session; that session starts a new chain and reads Limited,
  not Exhausted. It didn't happen in the measured runs. A longer `chainGapMs` would catch it and
  join more unrelated sessions.
- **One long session that drains a site** never forms a chain: it reads Limited.
- **Per station, not per site.** Stations sharing one battery or one grid connection are judged
  separately. Grouping stations into sites needs site data the platform doesn't have yet.
- **The reference never shrinks.** A charger that has been derated for good reads Limited forever,
  which is the honest answer, but it doesn't say "derated".
- **Simulated only.** The thresholds are set on simulated batteries. Real chargers that send
  `Power.Offered` may report it per phase only, in steps, or rarely; each would need checking
  against real traces before `power/v1` is trusted on them.
