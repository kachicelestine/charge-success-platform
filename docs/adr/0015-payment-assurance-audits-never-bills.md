# 0015 · Payment assurance audits payments against attempts, and never moves money

- Status: Accepted · 2026-12-25
- Carries out design doc 0002 §5 and answers its open question 3. Follows ADR 0020's per-station
  aggregate.

## Context

Drivers at public chargers increasingly pay by card on the spot. EU AFIR Article 5 requires a card
reader or contactless device on every publicly accessible point of 50 kW and above on the TEN-T
network from 1 January 2027, and the UK has required contactless on new points of 8 kW and above
since 2024. A card payment is a pre-authorisation hold that must become a capture, a release, or
both. When a charge fails, the hold is where the driver gets hurt: charged for nothing, money held
for days, two holds for one charge.

The platform already knows, with evidence, whether each attempt succeeded and how much energy it
delivered (`attempts.v1`). It doesn't know about money. Five questions had to be settled:

1. Does the platform take part in payment, or only check it?
2. Where do payment facts come from, and in what form?
3. How is a payment matched to an attempt, when providers and chargers share no ID?
4. How can answers stay independent of webhook duplication and reordering, and of when a check
   runs?
5. Where does the model live?

Research for this ADR (spec §2) found that OCPP 1.6 and 2.0.1 carry no payment messages, and that
OCPP 2.1's `NotifySettlement` reports a terminal's settlement (`Settled`, `Canceled`, `Rejected`,
`Failed`) but no hold or release. The payment provider is the only source that sees a hold's whole
life.

## Decision

1. **Audit, never bill.** A new core-domain context, `payment-assurance`, reads payment facts and
   attempts and publishes **findings** with a recommended refund or release. It never calls a
   payment provider, never holds credentials for one, and never sets a price. The platform stays
   outside the money path, exactly as the gateway stays transparent to the CSMS (ADR 0001): a bug
   here can produce a wrong recommendation, never a wrong charge.
2. **One published language for payment facts, `payment-events.v1`.** Five facts (`HoldPlaced`,
   `HoldIncreased`, `Captured`, `HoldReleased`, `Refunded`) in integer minor units with an ISO 4217
   currency, keyed by station, deduplicated by the provider's event ID. Whatever produces it is the
   anti-corruption layer: in this repo a simulated provider with labelled faults; in production a
   webhook receiver that verifies signatures, maps one provider's model, hashes the token and drops
   card data. OCPP 2.1 `NotifySettlement` and OCPI CDRs are later sources that map to the same facts
   (spec §9). The topic carries no card data.
3. **Matched by token, then by EVSE and time.** A payment carries the hash of the token the charger
   saw for it, hashed like ocpp-ingestion hashes tokens, so it matches the attempt's `tokenHash`. In
   OCPP 2.1 the payment reference *is* the `idToken`; in older integrations it is the one-off token
   the operator issues for a card payment. A hold the charger never saw (a second tap) falls back to
   its EVSE and time. A hold that matches nothing stays **unmatched**, and only the checks that don't
   need an attempt run on it: never a guess.
4. **Findings are a function of the facts, checked on event time.** Each hold's finding is computed
   from the set of its facts, its attempt and the policy, reading each fact by its own
   `occurredAt`, never by arrival. "Still held at the deadline" means "facts dated before the
   deadline left money open". So duplicates and reordering don't change an answer, and neither does
   checking late. A check runs when the station's clock passes a hold's deadline (the session's end
   plus 15 minutes), and a pipeline tick advances that clock for a station that has gone quiet. A late fact that changes an answer
   appends a revision; one that shows a finding never applied withdraws it.
5. **A per-station aggregate, `StationPayments`.** `attempts.v1`, `sessions.v1` and
   `payment-events.v1` are all keyed by station and read by one consumer group,
   `csp-payment-assurance`, with the range assignor, as diagnostics reads its inputs (ADR 0020).
   Sessions are needed because an attempt is decided *successful* about two minutes into charging:
   only the session's end says when the card should be settled, and only its final energy says
   whether anything was delivered. The aggregate holds the station's recent attempts, sessions,
   holds and findings, and writes `payment-findings.v1` through the transactional outbox.

## Consequences

- Exit criterion 7 becomes testable: the simulated provider injects payment faults with labels the
  pipeline can't see, and the verifier checks every one is found, with none on clean holds.
- Conservation (authorised + overrun = captured + released + open) and order independence are
  properties of a pure function, proved with property tests over shuffled, duplicated fact sets.
- A finding's revision number can differ between a live run and a replay, though its final kind,
  status and amounts can't. The verifier compares those, and treats `Withdrawn` as absent.
- The tick reads the wall clock in the composition root. It decides only *when* a finding is
  published, never *what* it says, so replays without ticks reach the same findings at the flush.
- New sensitive data enters: payment references and amounts. The threat model covers the payment
  feed (spoofed facts, card data leaking in, replayed webhooks).
- v1 can't judge a partial capture without a tariff, and doesn't cover contract or roaming payments
  (spec §10). Both are follow-ups, not silent gaps.

## Alternatives considered

- **Joining payments to attempts in SQL at query time** (as ADR 0023 does for NEVI exclusions).
  Rejected: a finding has a lifecycle (raised, resolved, withdrawn) that consumers need as events,
  and "still held at the deadline" needs facts by time, not the latest row.
- **A `PaymentCase` aggregate per attempt** (design doc 0002's first sketch). Rejected: a hold can
  arrive before its attempt, may match no attempt, and a second hold must find the first. The
  station is the smallest boundary that sees all of them, and its topics are already keyed by it.
- **Reading `NotifySettlement` from OCPP only.** Rejected for v1: it doesn't exist before 2.1, and
  it never shows a hold, so it can't find a stale hold or a double hold.
- **Flagging any capture on a failed attempt** (the design doc's first wording). Rejected: an
  attempt can fail the success policy and still deliver energy that is sold per kWh. v1 flags money
  taken for nothing; a proportionality check waits for a tariff.
