# payment-assurance

Bounded context · **core domain** · owner: payment-assurance team (CODEOWNERS)

## Purpose

Answers **who pays**. A driver whose charge failed should not pay for it, and a driver whose charge
succeeded should not have money held for days after it. For every card hold at a station, this
context matches the hold to the attempt it paid for, waits until the operator should have settled
it, and then checks it against what the attempt delivered. A hold that broke a rule gets one
finding, with the money to refund or release and the evidence behind it.

It **audits and never bills**: it moves no money, calls no payment provider and holds no card data
(ADR 0015). A late fact that changes an answer appends a revision; nothing is overwritten.

Rules: [payment-assurance spec](../../docs/specs/payment-assurance.md) · decision: ADR 0015 (audit,
never bill; one published language; a per-station aggregate).

**Status.** Built and tested: the domain, both stores, the use cases and the inbound adapters. It
runs in the pipeline (consumer group `csp-payment-assurance` on its three topics, co-partitioned;
its migrations; an outbox relay; a tick for quiet stations every minute) and offline, where a
simulated card-payment provider is its first source and the verifier grades every finding (design
doc 0002 §5.2). In the demo stack the seed publishes the simulated provider's facts as the run
goes, the API serves the findings and a summary, the dashboard shows them, and `verify` holds
each charger's findings to a replay. Not built: a receiver for a real provider's webhooks (spec
§9).

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Hold | Every payment fact with one payment reference: the money a provider set aside for one charge, and what happened to it |
| Payment reference | The provider's identifier for a hold (`paymentRef`). Opaque; never a card number |
| Authorised | Money the driver's card agreed to: `HoldPlaced` plus every `HoldIncreased` |
| Captured · Released · Refunded | Money taken, money given back before it was taken, money given back after |
| Open | Money still held: authorised less captured and released, never below zero |
| Excess | Money captured beyond what was authorised |
| Overrun | Captured and released together beyond what was authorised. It keeps the books whole: authorised + overrun = captured + released + open |
| Anchor | When a hold began: its `HoldPlaced`, or its earliest fact if that never came |
| Match | The attempt a hold paid for: by token (`token`), else by EVSE and time (`evse-time`), else none |
| Settle deadline | When the hold must be settled: the driver stopped charging (session end, or the attempt's decision if no session) plus 15 minutes. An unmatched hold: its anchor plus 60 minutes |
| Due | A hold whose settle deadline the station's clock has passed. Only a due hold is checked |
| Payment finding | One hold's verdict: `DoubleHold`, `ChargedForFailedAttempt`, `CaptureExceedsHold` or `StaleHold`, with a recommendation and evidence |
| Recommendation | The refund and the release, in minor units, that would put the driver right |
| Status | `Open` while the recommendation is not zero, `Resolved` once the money came back, `Withdrawn` once no rule applies |
| Tick | The pipeline's clock moving a quiet station forward, so a hold is checked even if the station sends nothing more |
| Station payments | The `StationPayments` aggregate: one station's holds, attempts, sessions and findings |

## Events

- **Consumes** `payment-events.v1` (from a payment source: the simulated provider first; provider
  webhooks, OCPP 2.1 `NotifySettlement` and OCPI CDRs later, each behind its own adapter),
  `attempts.v1` and `sessions.v1` (from charging-sessions). All three are keyed by station. Payment
  facts are deduplicated by their ID within a hold; attempt and session events by their per-station
  `seq`. A payment source this version doesn't list yet still reads. A fact that breaks the contract
  or the money rules (an amount that isn't a whole number of minor units from 0 to 10^9, a currency
  code that isn't three capital letters, the shape of ISO 4217, an empty reference, a charger ID
  outside the OCPP identity rules) is counted as invalid with its reason, never guessed.
- **Publishes** `payment-findings.v1` through the transactional outbox, mapped in
  `contract-mapper.ts`:
  - `PaymentFindingRaised`: a hold's first finding, revision 1.
  - `PaymentFindingRevised`: a later answer, with the previous kind, status and revision.

  Finding IDs are `${chargerId}/${paymentRef}` (a charger ID never holds a `/`); event IDs are
  `${chargerId}:p:${seq}`. Each event
  carries the full finding.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `PaymentsUnitOfWork` / `PaymentsTransaction` | outbound | `PostgresPaymentsStore` (the pipeline); `InMemoryPaymentsStore` (the offline pipeline, tests). One contract suite runs against both |
| `FindingsReadModel` | outbound (query) | the same store: each hold's latest finding, and their counts by kind, status and currency with the money at issue (counted in the store) |
| `assurePayments`, `tickQuietStations`, `flushAllPayments` | command | `createPaymentEventsHandler`, `createPaymentAttemptsHandler`, `createPaymentSessionsHandler`: Kafka batches in the pipeline, the same handlers offline. The tick runs on a timer in the pipeline; the flush is offline only |
| `paymentQueries` | query | the API (`GET /v1/payments/summary`, `GET /v1/payments/findings`); the verifiers (`make accuracy`, and `verify` on a live run) |

## Storage (schema `payments`)

| Table | Holds |
|---|---|
| `station_payments` | One row per station: the aggregate as JSON, with an optimistic `version` (ADR 0009). `clock` and `next_check_at` copy what the state says, so the tick finds quiet stations with a hold to check without loading every row |
| `findings` | The read model: each hold's latest finding. A row is only replaced by a later revision, so a redelivered batch can't roll an answer back. Checks: `Open` if and only if the recommendation is not zero; the currency is three capital letters; evidence never empty |
| `outbox` | `payment-findings.v1` events, written in the same transaction as the aggregate |

**Kafka.** One consumer group, `csp-payment-assurance`, reads all three input topics with the range
assignor, so a station's partition on each topic goes to the same consumer, as diagnostics does
(ADR 0020). The pipeline refuses to start if the partition counts differ. If they ever drift,
optimistic concurrency turns the second writer into a retry, not a lost update.

## Invariants (StationPayments, ADR 0015)

1. Each payment fact counts once in its hold. Each attempt and session event is applied at most
   once (one `seq` high-water mark per topic).
2. A hold's totals are a function of its set of facts: authorised + overrun = captured + released +
   open, whatever the order the facts came in.
3. A hold is matched to at most one attempt, by token first, then by EVSE and time.
4. A hold is checked once it is due, or on a flush. A hold whose attempt is still open, or whose
   session is still running, is never due, because the driver may still be charging.
5. A hold has at most one finding, by precedence: `DoubleHold`, `ChargedForFailedAttempt`,
   `CaptureExceedsHold`, `StaleHold`. A clean hold has none.
6. A finding's answer depends on the facts, the attempts, the sessions and the policy, reading each
   fact by its own time: not on arrival order, duplicates, batching, or when the check ran.
7. A finding is never deleted. A changed answer appends a revision; an unchanged one emits nothing.
   A hold whose rule stops applying is `Withdrawn`; one whose money came back is `Resolved`.
8. Ticks move only the time that decides what is due, and a station that stays quiet keeps moving.
   Pruning follows event time alone, by the slower of the station's two inputs (payment facts;
   attempts and sessions), so either consumer can lag the other by up to 30 days and catch up
   without changing an answer. Holds, attempts and sessions are kept for 7 days, and an
   `Open` finding, or a hold with a deadline it hasn't been checked against, for up to 30 days.
   The 30-day cap steps on its own, so an input that stops never keeps a hold past it.
9. Pruning never changes an answer: a hold stays with every hold placed before it on its attempt
   (the first hold proves a `DoubleHold`), and an attempt while a hold that can still arrive could
   match it. A fact for a hold already pruned is counted in `lateFacts`, never applied, and never
   starts a new hold.
10. Every sum is exact: at most 10^9 minor units per fact and 1,000 facts per hold (more are
    refused and counted in `refusedFacts`); read-side totals throw rather than round.

## Tests

77 domain specs and 4 properties. The specs cover:
- clean charges, each of the four findings and its precedence, and a long session that is not stale;
- `Resolved` and `Withdrawn` (a withdrawal showing the hold as it is now), matching by token and by
  EVSE and time with every window's edge, and two holds placed at the same instant;
- a session not heard of yet, idempotency, ticks that never move back, event order and numbering,
  and a deadline that moves after its hold was checked;
- what retention keeps and drops at each boundary, and that pruning never changes an answer: a
  `DoubleHold` keeps the hold before it, a late hold still finds a long charge, a retired reference
  never comes back;
- the money value objects, the bound per fact and the cap per hold, and code-point ordering.

The 4 properties: the books balance for any facts; the final answers don't depend on order,
duplicates or batching across the three topics; every injected fault is found and no clean hold gets
a finding; a recommendation never asks for more than the hold took or still holds.

Inbound adapter tests cover the three topics, unreadable payment facts and charger IDs outside the
identity rules rejected with a reason, and a payment source or attempt trigger added later.

One store contract suite runs against the in-memory store and real Postgres (Testcontainers). It
checks that the aggregate, outbox and read model are saved together; that a stale save is a
conflict with nothing kept; that only later revisions are projected; that counts agree with the
findings; that a quiet station is ticked past its deadline, and keeps moving while it stays quiet;
that findings page in code-point order; and that two holds whose charger and reference run together
alike keep their own findings. Both stores throw rather than round a money total past the safe
integers.

Mutation testing of the domain with Stryker (`pnpm mutation`; CI fails below 80%): **96.64%**, 690
of 714 mutants killed. Each of the 24 left changes nothing a caller can see: a comparison with
no clock yet, a tie between distinct payment references, a guard on a branch no input reaches, an
ID that can't exist, or a flag that only decides whether an unchanged state is copied. The first run
scored 79.94%, and the run after the review fixes 94.43%; the edges each found untested are now
specs.
