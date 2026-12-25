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

**Status.** The domain, both stores, the use cases and the inbound adapters are built and tested.
The pipeline wiring (the consumer group, migrations, outbox relay and tick timer) and the simulated
payment provider come next (design doc 0002 §5.2); until then nothing runs this module in the stack.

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
  or the money rules (an amount not in whole minor units, a currency not ISO 4217, an empty
  reference) is counted as invalid with its reason, never guessed.
- **Publishes** `payment-findings.v1` through the transactional outbox, mapped in
  `contract-mapper.ts`:
  - `PaymentFindingRaised`: a hold's first finding, revision 1.
  - `PaymentFindingRevised`: a later answer, with the previous kind, status and revision.

  Finding IDs are `${chargerId}:${paymentRef}`; event IDs are `${chargerId}:p:${seq}`. Each event
  carries the full finding.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `PaymentsUnitOfWork` / `PaymentsTransaction` | outbound | `PostgresPaymentsStore` (the pipeline); `InMemoryPaymentsStore` (the offline pipeline, tests). One contract suite runs against both |
| `FindingsReadModel` | outbound (query) | the same store: each hold's latest finding, and their counts by kind, status and currency with the money at issue (counted in the store) |
| `assurePayments`, `tickQuietStations`, `flushAllPayments` | command | `createPaymentEventsHandler`, `createPaymentAttemptsHandler`, `createPaymentSessionsHandler`: Kafka batches in the pipeline, the same handlers offline. The tick runs on a timer in the pipeline; the flush is offline only |
| `paymentQueries` | query | the API and the verifier (planned in the next pull request) |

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
8. Ticks move only the time that decides what is due. Pruning follows event time alone: holds,
   attempts and sessions are kept for 7 days, and an `Open` finding or an unchecked hold for up to
   30 days. A fact for a hold already pruned is counted in `lateFacts`, never applied.

## Tests

66 domain specs and 4 properties. The specs cover:
- clean charges, each of the four findings and its precedence, and a long session that is not stale;
- `Resolved` and `Withdrawn`, matching by token and by EVSE and time with every window's edge, and
  two holds placed at the same instant;
- a session not heard of yet, idempotency, ticks that never move back, event order and numbering;
- what retention keeps and drops at each boundary, and the money value objects.

The 4 properties: the books balance for any facts; the final answers don't depend on order,
duplicates or batching across the three topics; every injected fault is found and no clean hold gets
a finding; a recommendation never asks for more than the hold took or still holds.

Inbound adapter tests cover the three topics, unreadable payment facts rejected with a reason, and a
payment source added later.

One store contract suite runs against the in-memory store and real Postgres (Testcontainers). It
checks that the aggregate, outbox and read model are saved together; that a stale save is a
conflict with nothing kept; that only later revisions are projected; that counts agree with the
findings; and that a quiet station is ticked past its deadline.

Mutation testing of the domain with Stryker (`pnpm mutation`; CI fails below 80%): **96.47%**, 601
of 623 mutants killed. Each of the 22 left changes nothing a caller can see: a comparison with
no clock yet, a tie between distinct payment references, a guard on a branch no input reaches, or
a flag that only decides whether an unchanged state is copied. The first run scored 79.94%; the
edges it found untested are now specs.
