# Payment assurance spec: was the driver charged right?

- Status: **v1, in force** · 2026-12-25. §8 *Retention* revised the same day: pruning follows the
  slower of the station's two inputs, not the faster. No answer under v1 changes.
- Policy: `payment-assurance/v1`
- Code: [`station-payments.ts`](../../modules/payment-assurance/src/domain/station-payments.ts) (the
  aggregate), [`findings.ts`](../../modules/payment-assurance/src/domain/findings.ts) (the checks),
  [`matching.ts`](../../modules/payment-assurance/src/domain/matching.ts) (payment to attempt)
- Owner: `payment-assurance` (core domain)
- Contracts: `payment-events.v1` in
  ([schema](../../packages/event-contracts/src/schemas/payment-events.v1.ts)), `payment-findings.v1`
  out ([schema](../../packages/event-contracts/src/schemas/payment-findings.v1.ts))
- Design: [design doc 0002](../design/0002-m2-why-charging-fails.md) §5 · decision: ADR 0015

This document is the contract for what a payment finding means. Code that disagrees with it is a
bug. Changing a threshold means a new policy version and a new revision of this document: every
finding records the `policyVersion` that decided it.

## 1. The question

A driver who pays by card at a public charger gets a **pre-authorisation hold**: the card issuer
sets aside an estimated amount, and after the session the operator **captures** the real cost and
**releases** the rest. When something goes wrong, the driver pays for it:

- charged for a charge that never happened;
- money held for days after a failed attempt, because nobody released the hold;
- two holds for one charge (a card tapped twice, or an app and a card);
- charged more than was authorised.

The module answers one question for every hold: **was this driver charged right, given what the
charger did?** It never moves money. It recommends a refund or a release, with the evidence, and
watches for the money to come back.

## 2. Why this matters, and what the rules say

Read 2026-12-25 unless stated.

- **EU AFIR, Article 5(1)** ([Regulation (EU) 2023/1804, consolidated 14 Apr 2025](https://eur-lex.europa.eu/eli/reg/2023/1804/2025-04-14/eng)):
  publicly accessible recharging points deployed from 13 April 2024 must offer ad hoc payment with a
  widely used payment instrument, through a card reader, a contactless device that reads payment
  cards, or (below 50 kW) an internet payment such as a QR code. **From 1 January 2027**, points of
  50 kW and above on the TEN-T road network or in safe and secure parking areas, including those
  deployed before 13 April 2024, must have a card reader or a contactless device. Article 5(4): at
  50 kW and above the ad hoc price is per kWh, plus an optional occupancy fee per minute.
- **UK Public Charge Point Regulations 2023**
  ([regulation 5](https://www.legislation.gov.uk/uksi/2023/1168/regulation/5/made)): new public
  charge points of 8 kW and above, and existing rapid ones, must take contactless payment, with no
  pre-existing contract. [Regulation 6](https://www.legislation.gov.uk/uksi/2023/1168/regulation/6/made)
  requires payment roaming within two years. The
  [government guidance](https://www.gov.uk/government/publications/the-public-charge-point-regulations-2023-guidance/public-charge-point-regulations-2023-guidance)
  (read 2026-12-22) defines an `AVAILABLE` EVSE as one with no fault that would stop a charge,
  **"including the ability to pay for a charge via contactless"**: a broken payment path is a
  reliability failure, not only a billing one.
- **Holds expire on their own, slowly.** Card networks keep an authorisation valid for days, not
  minutes. One payment provider's documentation lists 5 days (Visa, customer-initiated, online) and
  2 days for most networks' in-person payments, after which an uncaptured hold is released
  ([Stripe, "Place a hold on a payment method"](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method)).
  A hold nobody releases ties up the driver's money for that long.
- **Holds can grow.** Card networks let EV charging (merchant category 5552) use estimated and
  incremental authorisations, so a long session can raise its hold
  ([Stripe, "Increment an authorization"](https://docs.stripe.com/payments/incremental-authorization),
  which lists EV charging among the eligible merchant categories). Visa's guidance, seen through a
  search excerpt and not read in full, requires an incremental authorisation when the final amount
  exceeds the estimate. A capture above everything authorised is a finding.
- **OCPP 2.1 reports payment outcomes.** OCPP 2.1 adds `NotifySettlement`
  ([official JSON schema, OCPP 2.1 Edition 1](https://github.com/mobilityhouse/ocpp/blob/master/ocpp/v21/schemas/NotifySettlementRequest.json),
  read through the GitHub API): a payment terminal's settlement, with the payment reference
  (`pspRef`, also used as the `idToken` value), the amount settled or attempted, a status
  (`Settled`, `Canceled`, `Rejected`, `Failed`) and the transaction ID, which is empty when the
  payment was cancelled before a transaction started. OCPP 1.6 and 2.0.1 have no payment messages.
  OCPP 2.1 settles; it reports no holds or releases. So the feed this module needs comes from the
  payment provider, and `NotifySettlement` is a second, later source (§9).
- **Drivers notice.** Holds taken for a charge that never happened, and two holds from an app and a
  card together, are common driver complaints
  ([Best Chargers guide](https://www.bestchargers.co.uk/public-charger-takes-payment-no-charge/),
  read 2026-12-22).

## 3. The input: payment facts

`payment-events.v1` carries one fact per message, keyed by `chargerId`, written by a payment feed
adapter (in this repo, the simulated provider in `scenarios/`; in production, a provider webhook
receiver, §9). Amounts are integers in **minor units** (cents, pence), from 0 to 10^9 per fact (ten
million in major units, far above any charge), with a currency code in the shape of ISO 4217 (three
capital letters; membership of the list isn't checked). A fact outside these is invalid. A hold holds
at most 1,000 distinct facts and refuses more, counting them, so every sum stays below 10^12 and is
exact.

| Type | Meaning | Fields beyond the envelope |
|---|---|---|
| `HoldPlaced` | The issuer authorised an estimated amount | `paymentRef`, `evseId` (or null: one terminal for a whole site), `tokenHash` (or null), `amountMinor`, `currency` |
| `HoldIncreased` | An incremental authorisation added to it | `paymentRef`, `amountMinor` (the increase), `currency` |
| `Captured` | The operator took money from it | `paymentRef`, `amountMinor`, `currency` |
| `HoldReleased` | The operator released the uncaptured rest | `paymentRef`, `amountMinor`, `currency` |
| `Refunded` | Money already captured went back | `paymentRef`, `amountMinor`, `currency` |

The envelope is `id` (the provider's event ID: the deduplication key), `chargerId`, `occurredAt`
(when the provider says it happened) and `source` (`simulated`, `provider-webhook` or
`ocpp-settlement`; extensible).

- **`paymentRef`** identifies one hold at the provider. It is opaque, and it is what an operator
  needs to act on a recommendation.
- **`tokenHash`** is the token the charger saw for this payment, hashed exactly as ocpp-ingestion
  hashes tokens (HMAC with the pipeline's pepper). The adapter hashes it before publishing, so no
  raw token or payment reference that a charger saw crosses Kafka. In OCPP 2.1 the payment
  reference is the `idToken` value; in 1.6 and 2.0.1 integrations, the one-off token the operator
  issues for the card payment.
- **No card data, ever.** No card number, expiry, name or cardholder detail is in the contract, and
  an adapter that receives one must drop it.

Facts can arrive **duplicated and out of order** (providers retry webhooks and don't promise
order). Every check below is a function of the *set* of facts, so neither changes an answer.

## 4. Holds, in money

For each `paymentRef`, from its facts (duplicates by `id` count once):

- **authorised** = Σ `HoldPlaced` + Σ `HoldIncreased`
- **captured** = Σ `Captured`; **released** = Σ `HoldReleased`; **refunded** = Σ `Refunded`
- **open(t)** = max(0, authorised − captured − released), counting only facts with `occurredAt` ≤ t
- **excess** = max(0, captured − authorised): money taken that the driver never authorised
- **overrun** = max(0, captured + released − authorised): money moved beyond the hold, either way
- **placed at**: the earliest `HoldPlaced`; if none has arrived, the earliest fact (the anchor)

The hold's currency is its `HoldPlaced` currency, or else its earliest fact's (by time, then ID). A
fact in another currency is kept as evidence and counted in no sum.

**Conservation** (property-tested): for every hold, authorised + overrun = captured + released +
open, at every instant, in every arrival order.

## 5. Which attempt a hold belongs to

A hold is matched to one attempt at the same station, from `attempts.v1`. An attempt is **active**
from `matchWindowMs` before it started until its session ended (`sessions.v1`), or, with no
session, until it was decided; an attempt still open, or whose session is still running, is active
from then on. First rule that matches:

1. **Token** (`matchedBy: token`): an attempt with the hold's `tokenHash` that started within
   `matchWindowMs` of the hold's anchor. The nearest start wins; a tie goes to the lower attempt ID.
2. **EVSE and time** (`matchedBy: evse-time`): the hold names an EVSE, and an attempt on that EVSE
   was active at the anchor. The nearest start wins; a tie goes to the lower attempt ID.
3. **None**: the hold is unmatched. Unmatched is an answer, not a guess: no check that needs the
   attempt runs on it.

The match is recomputed from the attempts held whenever they change, so an attempt that arrives
after its hold still claims it.

## 6. When a hold is checked

A hold is **due** at its deadline, `settleWithinMs` after the driver stopped charging:

- matched to an attempt with a session: the session's end + `settleWithinMs`. An attempt is
  decided *successful* about two minutes into charging (FTCSR spec §4), long before the card can be
  settled, so its decision time is never the deadline;
- matched to a decided attempt with no session: its `decidedAt` + `settleWithinMs`;
- matched to an attempt still open, or whose session is still running: not yet due, not even on a
  flush (nothing can be said about a charge still in progress);
- unmatched: its anchor + `orphanAfterMs`.

It is checked once the station's clock passes the deadline, and again whenever one of its facts,
its attempt, or another hold on its attempt changes. A hold remembers the deadline it was last
checked against: when its deadline moves (its attempt arrives after it was checked unmatched, or its
session ends later), it is due again, and the station's next check says when. The station's clock is the latest
`occurredAt` it has seen on either topic, or a tick from the pipeline's clock (§8). Each check
reads facts **by their own time**, never by arrival, so checking later can only add facts that
happened later. That is why the answer never depends on when the check ran.

## 7. The findings (`payment-assurance/v1`)

A hold has at most one finding. The first rule that matches decides its kind:

| # | Kind | When | Recommended (now) |
|---|---|---|---|
| 1 | `DoubleHold` | Another hold on the same attempt was placed earlier (a tie goes to the lower `paymentRef`) and was still open when this one was placed. The later hold is the extra one | release its open amount; refund what it captured, net of refunds |
| 2 | `ChargedForFailedAttempt` | Its attempt failed under the success policy, delivered no more than `noEnergyWh` (the session's final energy where there is one, else the attempt's), and money was captured | refund the capture, net of refunds; release its open amount |
| 3 | `CaptureExceedsHold` | captured > authorised | refund the excess, net of refunds |
| 4 | `StaleHold` | open(deadline) > 0: money still held when the operator should have settled | release its open amount |

- **Status.** `Open` while the recommendation is more than zero; `Resolved` once the money is back
  (refunded or released); `Withdrawn` when a later fact shows the finding never applied (a late
  `HoldIncreased` covers the capture, a late attempt changes the match). A finding is never deleted.
- **A failed attempt that delivered some energy is not a finding when it is billed.** AFIR prices
  ad hoc charging per kWh at 50 kW and above, so energy delivered is energy sold, even when the
  session ended too early to count as a success. Rule 2 flags money taken for **nothing**.
  Checking that a partial capture is proportionate needs the tariff, which v1 doesn't read (§10).
- **A hold on a successful attempt that was settled** in time, with no excess and no other hold, has
  no finding. That is the clean case, and most holds end there.
- **Every finding carries its evidence:** the hold's payment event IDs, its totals, the matched
  attempt's ID, outcome, failure reason, energy and charger-event seqs, and how it was matched.

### Policy `payment-assurance/v1`

| Parameter | Value | Why |
|---|---|---|
| `settleWithinMs` | 15 minutes | An integration captures or releases when the session ends. Fifteen minutes allows for webhook delays and clock skew between the charger and the provider |
| `orphanAfterMs` | 60 minutes | How long an unmatched hold waits for its attempt to arrive on `attempts.v1` |
| `matchWindowMs` | 10 minutes | A driver taps before plugging in (tens of seconds) or after; ten minutes covers both without reaching the previous driver |
| `noEnergyWh` | 0 | Nothing delivered means nothing delivered |
| `quietForMs` | 20 minutes | Longer than `settleWithinMs`, so one quiet period makes a hold decided at the station's last event due |
| `retentionMs` | 7 days | Facts, holds and attempts behind the slower of the station's two clocks by more than this are pruned, unless a finding on them is still `Open` (§8, *Retention*) |
| `maxRetentionMs` | 30 days | An `Open` finding older than this leaves the aggregate. Its last snapshot stays in the read model |

## 8. Events out, and time

`payment-findings.v1`, keyed by `chargerId`, `seq` gap-free per station:

- `PaymentFindingRaised`: the first answer for a hold, revision 1.
- `PaymentFindingRevised`: a later revision (another kind, amount or status), with the previous
  kind, status and revision.

Each carries the full finding snapshot. The finding ID is `${chargerId}/${paymentRef}`: a charger
ID never holds a `/` (OCPP 2.0.1 identity), so no two holds share one.

**Live equals replay.** A finding's final kind, status and amounts are a function of the facts,
the attempts and the policy, not of the order they arrived in or when the check ran. Revision
numbers can differ between two runs (a check before a late fact raises then revises; a check after
it raises once). The verifier compares final findings, and treats `Withdrawn` as no finding.

**Where the answer is read.** The query API serves the latest revision of each finding:
`GET /v1/payments/findings` lists them newest hold first, for a range of placement times and
optionally one charger, kind or status, and `GET /v1/payments/summary` counts them by kind and
status, with the money to refund and to release in each currency. The dashboard reads both. In the
demo stack, `verify` replays the stored evidence with the webhooks the seed published, each where
it was sent (§9), and requires every charger's final findings to match the replay's: kind, status,
currency, hold, recommendation, attempt, placement, deadline and policy. A different revision or
evidence is reported, not gated. It also requires the summary to match when the stack holds only
that run's chargers, and no fact too late to count, live or in the replay.

**Ticks.** A station whose last driver has left sends nothing more, so its clock would stop with a
stale hold unchecked. The pipeline ticks a station that has had nothing for `quietForMs` (20
minutes) of real time and still has a hold to check: it moves the station's audit clock (the later
of its last event time and its last tick) on by `quietForMs`, as if the charger's clock had kept
running. A station that stays quiet keeps moving, so an unmatched hold, due an hour after it was
placed, is reached in three quiet periods. A tick moves only the time used to decide what is due,
never the time used to prune, and because checks read facts by their own time, a tick changes
nothing but when a finding is published. Offline runs flush instead.

**Retention.** Pruning follows event time in 1-hour steps, and never changes an answer. It follows
the slower of the station's two clocks: the latest payment fact, and the latest attempt or session.
A consumer that falls behind the other then catches up and finds every hold and attempt it needs.
That consumer might be the attempts consumer after an outage, or every consumer in a demo that
compresses days into seconds, where payments reach Kafka directly and attempts go through the
pipeline. Pruning by the faster clock was the first version: in the live demo it pruned a double
tap's first hold, and holds charged for nothing, before the attempts that explained them arrived,
and nothing counted it. Every hold has an attempt, but most attempts have no hold. So a station
that has shown no attempt yet keeps its holds up to the cap, while a station that has never had a
card payment prunes by its attempts alone. Nothing stays more than 30 days behind the station's
latest event: the horizon and that hard cap each prune when they have moved an hour, so an input
that stops holds the horizon back but never the cap. The horizon never moves back, even when a
station's first card payment is dated behind its attempts. A hold stays 7 days after its last fact; one with an `Open` finding, or with a deadline it
hasn't been checked against, stays up to 30 days after it was placed. A hold that stays keeps with
it every hold placed before it on its attempt, because its answer reads them (the first hold is what
proves a `DoubleHold`). An attempt stays while a kept hold matches it, while it is open, or while a
hold dated after the horizon could still match it (by token, it started within the match window; by
EVSE, its driver was still charging). A session stays while a kept attempt uses it, or ended within
the retention. A pruned hold's reference is remembered for 30 days: a fact for it after that counts
as late, rather than starting a new hold that lacks its money. Late facts, and facts a full hold
refuses, are counted on the aggregate (`lateFacts`, `refusedFacts`). The pipeline meters them as
`payment_facts_uncounted_total` by reason and logs every batch that has any, and the verifier
fails a run with any late fact.

## 9. Sources of payment facts

| Source | Status | What it gives |
|---|---|---|
| Simulated provider (`scenarios/src/payments.ts`) | **built** (slice 7b); **live** in the demo stack (7c) | Holds, increases, captures and releases for simulated drivers who pay by card, delivered up to 3 minutes late and some twice, with five labelled faults the pipeline can't see: a double tap, a capture for nothing, an over-capture, a hold never released, a payment timeout. Graded in `scenarios/src/ground-truth/payments.ts` ([ground-truth spec](ground-truth.md) §6). In the demo stack the seed publishes each charger's webhooks to `payment-events.v1`, keyed by station, just before the first message the charger sends once its clock has passed their delivery time, with tokens hashed with the stack's pepper (`scenarios/src/live-payments.ts`). It stands in for a webhook receiver, which no source needs yet |
| Provider webhooks | later | The same facts from a real provider. The receiver is the anti-corruption layer: it verifies each webhook's signature, maps it to `payment-events.v1`, hashes the token and drops card data |
| OCPP 2.1 `NotifySettlement` | later | The final settlement from a payment terminal at the charger, through the gateway. It gives a capture or a cancellation, not the hold, so it corroborates the provider's facts rather than replacing them |
| OCPI 2.2.1 CDRs | later | The roaming record of a session's cost (`total_cost`, `auth_method`, `authorization_reference`). A CDR can't be deleted; it is corrected by a credit CDR with negative amounts ([OCPI 2.2.1 CDR module](https://github.com/ocpi/ocpi/blob/release-2.2.1-bugfixes/mod_cdrs.asciidoc)). Useful for contract (roaming) payments, which have no hold |

## 10. Known limits of v1

- **No tariff.** v1 can't say a partial capture was too high, only that a capture on nothing, or
  above the hold, was wrong. A tariff source (OCPI Tariffs, OCPP 2.1 cost details) is v2.
- **Contract and roaming payments** have no hold, so only rule 2 could apply, and v1 reads no CDRs.
- **Unmatched holds** get `StaleHold` and `CaptureExceedsHold` only. Whether an unmatched capture
  was right needs the attempt.
- **Clock skew** between charger and provider shifts deadlines by the skew. Fifteen minutes leaves
  room for clocks synchronised to a few seconds, not for a clock an hour out.
- **Inputs far apart.** A station's first card payment arriving more than 7 days after its attempts
  is late: until a station has shown a card payment, its attempts prune by their own clock. Inputs
  more than 30 days apart are past the cap: a hold leaves at 30 days whatever has arrived, and an
  attempt that arrives after its hold has left is not counted. Late payment facts are counted and
  fail the verifier; late attempts are not counted.
- **One station, one consumer.** Like diagnostics, the module reads `attempts.v1`, `sessions.v1`
  and `payment-events.v1` in one consumer group, and the three topics need the same partition
  count.
