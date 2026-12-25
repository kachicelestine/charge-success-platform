# StationPayments (payment-assurance, core domain)

**Purpose.** Decide, for every card hold at one station, whether the driver was charged right for
what their attempt delivered. Give each hold at most one finding, with the money to refund or
release, once the operator should have settled it. Append a revision when a late fact changes the
answer.

**Identity and lifecycle.** One per station (`chargerId`). Holds, attempts and sessions are entities
inside it; findings are referenced elsewhere by `${chargerId}/${paymentRef}` (ADR 0015). Code:
`modules/payment-assurance/src/domain/station-payments.ts`, `hold.ts`, `matching.ts`,
`findings.ts`, `facts.ts`, `money.ts`, `policy.ts`.

## Why the station, not the hold or the attempt

- A hold can arrive before its attempt, after it, or match no attempt at all. A per-attempt
  aggregate would have nowhere to put it.
- A second hold on one attempt (`DoubleHold`) must find the first, and the first may belong to
  another payment reference.
- Payments, attempts and sessions arrive on three topics, all keyed by station, with no order
  between them.

All three need the station's recent holds, attempts and sessions inside one consistency boundary,
with one writer. It is the same choice as `StationDiagnosis` (ADR 0020).

## Invariants

1. Each payment fact counts once in its hold. Each attempt and session event is applied at most
   once (one `seq` high-water mark per topic).
2. A hold's totals are a function of its set of facts: authorised + overrun = captured + released +
   open, whatever the order the facts came in.
3. A hold is matched to at most one attempt: by token within 10 minutes of its start (nearest
   wins), else by an attempt active on the same EVSE at the hold's anchor.
4. A hold is checked once the station's clock passes its settle deadline, or on a flush, and again
   whenever that deadline moves. A hold whose attempt is open, or whose session is still running, is
   never due.
5. A hold has at most one finding, by precedence: `DoubleHold`, `ChargedForFailedAttempt`,
   `CaptureExceedsHold`, `StaleHold`. A clean hold has none.
6. The answer depends on the facts, attempts, sessions and policy, reading each fact by its own time:
   not on arrival order, duplicates, batching, or when the check ran.
7. A finding is never deleted. A changed answer appends a revision; an unchanged answer emits
   nothing. `Withdrawn` when no rule applies any more; `Resolved` when the money came back.
8. Ticks move only the time that decides what is due; pruning follows event time alone, by the
   slower of the station's two inputs (payment facts; attempts and sessions), up to the cap.
9. Pruning never changes an answer: a hold stays with every hold its answer reads, an attempt while
   a hold that can still arrive could match it, and a retired hold never comes back.

## Commands → events

| Command | Domain events → integration events |
|---|---|
| `AssurePayments` (a batch of facts from `payment-events.v1`, of attempt events from `attempts.v1`, or of session events from `sessions.v1`) | `PaymentFindingRaised`, `PaymentFindingRevised` → `payment-findings.v1` (the full finding each time) |
| `TickQuietStations` (the pipeline's timer, about once a minute) | the same, for holds that fell due while the station was quiet |
| `FlushAllPayments` (the end of an offline run) | the same, for every hold whose deadline can be known |

Integration events are mapped from domain events in `adapters/outbound/contract-mapper.ts` and
written to the outbox in the same unit of work. Event IDs are `${chargerId}:p:${seq}`.

## What it holds, and for how long

| Part | Kept |
|---|---|
| Holds, with their facts | 7 days after their last fact, by the slower of the station's two event-time clocks; while the station has shown no attempt, up to the cap. A hold with an `Open` finding, or with a deadline it hasn't been checked against, stays up to 30 days after its anchor (the input topics' retention), and with it every hold placed before it on its attempt. At most 1,000 facts each |
| Attempts | While a kept hold matches them, while open, while they started within the retention and match window, or while their driver charged past the retention (a late hold can match them by EVSE). One whose session never arrives leaves at 30 days |
| Sessions | While a kept attempt uses them, or while they ended within the retention |
| Findings | The last published finding of each kept hold. A pruned finding's last snapshot stays in the read model |
| Retired references | Each pruned hold's `paymentRef`, for 30 days: a fact for one counts as late instead of starting a hold that lacks its money |
| `lateFacts`, `refusedFacts` | Counts of facts dated before the prune horizon or for a retired hold, and of facts past a hold's 1,000 |

Pruning runs when the horizon or the hard cap has moved an hour, so a busy station doesn't rescan
its holds on every event, and an input that stops never keeps a hold past the cap. The horizon
(`prunedBefore`) never moves back; `cappedBefore` records the cap the last prune applied.

## Throughput and size

One save per station per batch on any of its three topics. A station sees a few holds an hour at
most (one per charge), so the aggregate holds tens of holds, not thousands.

Measured offline on `payment-faults` (simulated, seed 11: 40 chargers over 14 days, 2,022 card
holds, 6,327 webhooks), at the end of the run:

| Per station | Median | Largest |
|---|---|---|
| Aggregate as JSON | 38.6 kB | 52.1 kB |
| Holds kept | 28 | 43 |
| Attempts kept | 50 | 66 |
| Sessions kept | 40 | 49 |
| Findings kept | 5 | 12 |
| Retired references | 21 | 29 |
| Saves over the run | 277 | 372 |

Retention keeps it flat: two weeks in, a station holds about a week of its charges, so the
aggregate stays around 50 kB however long it runs.
