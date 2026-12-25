# StationPayments (payment-assurance, core domain)

**Purpose.** Decide, for every card hold at one station, whether the driver was charged right for
what their attempt delivered. Give each hold at most one finding, with the money to refund or
release, once the operator should have settled it. Append a revision when a late fact changes the
answer.

**Identity and lifecycle.** One per station (`chargerId`). Holds, attempts and sessions are entities
inside it; findings are referenced elsewhere by `${chargerId}:${paymentRef}` (ADR 0015). Code:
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
4. A hold is checked once the station's clock passes its settle deadline, or on a flush. A hold
   whose attempt is open, or whose session is still running, is never due.
5. A hold has at most one finding, by precedence: `DoubleHold`, `ChargedForFailedAttempt`,
   `CaptureExceedsHold`, `StaleHold`. A clean hold has none.
6. The answer depends on the facts, attempts, sessions and policy, reading each fact by its own time:
   not on arrival order, duplicates, batching, or when the check ran.
7. A finding is never deleted. A changed answer appends a revision; an unchanged answer emits
   nothing. `Withdrawn` when no rule applies any more; `Resolved` when the money came back.
8. Ticks move only the time that decides what is due; pruning follows event time alone.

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
| Holds, with their facts | 7 days after their last fact, by the station's event-time clock. A hold with an `Open` finding, or not yet checked, stays up to 30 days after its anchor (the input topics' retention) |
| Attempts | While a kept hold matches them, while open, or while they started within the retention and match window |
| Sessions | While a kept attempt uses them, or while they ended within the retention |
| Findings | The last published finding of each kept hold. A pruned finding's last snapshot stays in the read model |
| `lateFacts` | A count of facts dated before the prune horizon for a hold no longer held |

Pruning runs in 1-hour steps, so a busy station doesn't rescan its holds on every event.

## Throughput and size

One save per station per batch on any of its three topics. A station sees a few holds an hour at
most (one per charge), so the aggregate holds tens of holds, not thousands. Sizes are measured on the
simulated payment provider in the pull request that wires it into the pipeline, and recorded here.
