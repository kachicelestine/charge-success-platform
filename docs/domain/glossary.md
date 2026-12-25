# Glossary (ubiquitous language)

One meaning per term per context. A new term enters this page in the same PR that introduces it
in code. Terms that mean different things in different places are named apart.

| Term | Context | Meaning |
|---|---|---|
| Charging station / EVSE / connector | all | The OCPP 2.0.1 hierarchy. OCPP 1.6 "charge point / connector" maps into it inside ocpp-ingestion (1.6 connector N → EVSE N, connector 1) |
| Charger event | ocpp-ingestion (published) | One canonical, version-neutral fact about a charger (`charger-events.v1`), with a gap-free per-charger `seq` |
| Frame stream | ocpp-ingestion | The aggregate holding what ingestion remembers about one charger: connection high-water marks, recent message keys, pending calls, transaction context, clock skew |
| Mirror gap | gateway, ocpp-ingestion | Mirrored records that were lost or refused (WAL full). Always reported, never silent |
| `OcppTransactionId` | ocpp-ingestion | OCPP's transaction identifier. Not a session |
| Vehicle ID | ocpp-ingestion | A car's own ID token: an Autocharge `VID:` MAC address, or a 2.0.1 `MacAddress` token. Pseudonymised before any frame is stored or read, never kept (ADR 0013) |
| Vehicle signature | ocpp-ingestion (published) | What a vehicle ID says about the car on `AuthorizationResolved`: its `administration` (`Universal`, `Local`, `Unknown`) and, only when `Universal`, the 24-bit vendor `prefix`. Never the address |
| Pseudonym | ocpp-ingestion | What replaces a vehicle ID in stored frames: the prefix if universal, and a keyed digest. One per car, recognised and never pseudonymised twice (`docs/specs/vehicle-identification.md` §3) |
| Event time | all | When something happened at the charger. The charger's timestamp, or `receivedAt − skew` when the message has none |
| Attempt | charging-sessions | A driver's intent to charge at a connector, whether or not a transaction ever starts |
| First attempt | charging-sessions | An attempt that is not a retry (FirstAttemptPolicy v1: no failed attempt decided on the same station in the previous 10 minutes) |
| Successful attempt | charging-sessions | Meets SuccessPolicy v1: ≥ 200 Wh and ≥ 2 min charging within 15 min of the attempt start |
| Failure reason | charging-sessions | Why an attempt failed, from a closed list (`AuthorizationRejected`, `NoTransaction`, `ConnectorFaulted`…). Root causes (MREC) belong to diagnostics |
| Session | charging-sessions | Our record of energy delivery, referencing attempts by ID |
| FTCSR | charging-sessions | First-time charge success rate: successful first attempts ÷ decided first attempts |
| Attempt success rate | charging-sessions | Successful attempts ÷ decided attempts, retries included |
| Uptime | charger-health | Port availability by the NEVI formula, and only that |
| Port state | charger-health | `Up`, `Down`, `Offline` or `Unknown` |
| Reported status | charger-health | What the charger said about a connector. Never bare "status" |
| Status time | charger-health | Per EVSE of an open-data feed, how long it spent in each published status, or *unobserved*; settled up to the newest fact applied (`docs/specs/status-time.md`) |
| Status segment | charger-health | A period of one EVSE in one published status and description. A change closes it at the poll that saw the change |
| Coverage | charger-health | Time the collector saw a feed: from a complete poll until the next one, for at most 30 minutes (status-time v1) |
| Unobserved | charger-health | Time an EVSE was published but outside coverage: the host asleep, our network down, or the feed down. Never counted as any status |
| Feed timeline | charger-health | The aggregate for one feed: each published EVSE's open segment and the feed's coverage |
| Power offered | charger-health | The most a charger offered the car at a moment: OCPP `Power.Offered`, all phases (`MeterSampled.powerOfferedW`). Not the power drawn, which the car decides |
| Station power | charger-health | The aggregate for one station's supply: its reference, its open transactions and its current chain (`docs/specs/power-signals.md`) |
| Reference power | charger-health | The most a station has offered in any reading. It only grows; every supply verdict is a share of it |
| Chain | charger-health | Back-to-back sessions at one station: each started within 15 minutes of the previous one's end (`power/v1`). A session with no offered-power reading breaks it |
| Supply verdict | charger-health | What the site could give one session: `Full`, `Limited`, `Depleting`, `Exhausted` (a depleting chain with nothing left) or `Unknown`, by `power/v1`. Published per session on `signals.v1`; diagnostics matches it to the transaction end it summarises by that end's `seq` (ADR 0022) |
| Offered-power ratio | charger-health | Power offered ÷ reference power, weighted by session time: how much of its best a site offered. Reported in place of the delivered-power ratio, which OCPP can't give |
| Delivered-power ratio | charger-health | Power delivered vs the lesser of the vehicle's request and the dispenser's rating. Needs the vehicle's request, which OCPP doesn't carry, so it isn't computed (power-signals spec §6) |
| Observed availability | charger-health (M2) | What sessions show about a connector. A mismatch with reported status is a **status discrepancy** |
| Outage segment | charger-health | A maximal interval in which one port is in one outage state, `Down` or `Offline`: the seq and instant that opened and closed it, the state the port came from and went to next, and whether the whole station caused it. A port's segments add up to its outage time (ADR 0023) |
| Outage / excluded outage | compliance | A downtime interval (for NEVI, an outage segment); excluded only with a permitted category **and** evidence. `us-nevi-680.116@v1` excludes a segment when every failure case about it is `direct` and in one excludable domain (Power → utility interruption, Vehicle → vehicle fault) and the port went straight back to `Up` |
| Counted reason | compliance | Why an outage stays counted toward NEVI downtime: `NoFailureCase`, `NotPowerOrVehicle`, `ConflictingAnswers`, `StillOpen`, `NotFollowedByUp` or `AfterAnotherOutage` (`docs/specs/nevi-uptime.md` §4) |
| Rule pack | compliance | A versioned, pure policy for one regulation (`uk-pcpr-2023-reg7@v1`, `eu-afir-art20-data@v1`, `us-nevi-680.116@v1`), with its own spec and hand-computed fixtures; every report names it |
| Rapid charge point | compliance | 50 kW or above (UK regulation 2), assessed per EVSE |
| Ineligible for measurement | compliance | UK regulation 7(3)(b): time in unknown or blocked. The regulation counts it as reliable; the guidance's formula exempts it. Reports give both figures |
| Access hours | compliance | When a site is open; UK reliability is assessed only then (regulation 7(5)). Weekly hours are UK local time; unpublished hours read as always open |
| Completeness (AFIR) | compliance | Time with a status that says whether the point works and, if it does, whether it is free, over observed time (`eu-afir-art20-data@v1`) |
| Unobserved cause | compliance | Whose doing an unobserved moment was, from the polls that could have observed it: ours (not polled, not reached), the feed's (refused), or unclear (backing off, or anything else). Never the feed's without a refusal (`unobserved-cause@v1`) |
| Feed label | compliance | How a published report names a feed: `feed-` and 8 hex digits of a keyed HMAC of its ID, with a key that is never committed (ADR 0014, decision 5) |
| Size band | compliance | A network's EVSE count as a report shows it: none, under 100, 100–999, 1,000–4,999, 5,000 or more |
| Fault domain | diagnostics, verifier | Who a failure belongs to: Vehicle, Charger, Power or Service, or Unknown with a reason. Never guessed |
| Failure case | diagnostics | One failed attempt's diagnosis: its attribution, the policy version that decided it, its revision and its evidence bundle. One per failed attempt, inside `StationDiagnosis` (ADR 0020) |
| Attribution policy | diagnostics | The versioned rules that decide a failure case (`attribution/v2` live, `attribution/v1` kept for comparison; `docs/specs/fault-attribution.md`). The first rule that matches decides; rules, not a model (ADR 0012) |
| Unknown reason | diagnostics | Why the evidence names no single side: `EitherSideCanStop`, `ConflictingEvidence`, `EvidenceExpired`… Set exactly when the domain is Unknown |
| Confidence | diagnostics | `direct` (the attempt's own evidence names the cause), `pattern` (inferred across sessions: in v2, a supply verdict that reads the station's earlier sessions) or `none` (Unknown) |
| Next action | diagnostics | What an operator should do about a failure: `CheckSiteSupply`, `RemoteResetThenTechnician`, `CheckAuthorization`, `NoChargerAction`… |
| MREC code | diagnostics | A ChargeX Minimum Required Error Code (`CX001`…), or none with the reason: no code for the cause, a code not in MREC, or no fault reported (`docs/specs/mrec-mapping.md`) |
| Evidence bundle | diagnostics | A failure case's evidence: the attempt's own charger-event `seq`s plus the facts the rule used. Never empty |
| Attempt window | diagnostics | The facts that belong to a failed attempt: from its start until its EVSE is available again, and its own transactions' facts until two minutes after the decision |
| Pattern rule | diagnostics | A rule whose evidence comes from outside the attempt's own facts. In `attribution/v2` there is one, `power.supply-exhausted`: no energy, nothing from the car, and an `Exhausted` verdict blame the power. Fault codes, stop reasons and restarts still decide before it, and any sign from the car stops it. It runs before the charger's own suspension, because that suspension is what a drained site looks like from the charger (ADR 0022) |
| Waiting for supply | diagnostics | A failed attempt whose transaction ended is held for that session's supply verdict, up to 10 minutes of charger time. Without one it is decided anyway; a verdict that arrives later can append a revision (ADR 0022) |
| Reclassification | diagnostics | A late fact that changes a case's answer: a new revision and a `FailureReclassified` event. Never an overwrite |
| Ground truth | verifier (`scenarios`) | Who really failed in a simulated fault: one label per failing behaviour (true domain, cause, MREC code). Only the verifier may import it (`no-peeking-at-ground-truth`; `docs/specs/ground-truth.md`) |
| Run manifest | verifier (`scenarios`) | One entry per behaviour the simulator played: charger, protocol version, EVSE, behaviour, start and end, the token presented and the energy delivered. Returned to the caller, never given to the pipeline |
| Payment ledger | verifier (`scenarios`) | The simulated card-payment provider's record of each hold: what it authorised, captured and released, and the provider fault it injected, if any. Returned to the caller, never given to the pipeline |
| Provider fault | verifier (`scenarios`) | One of five things the simulated provider gets wrong on purpose (`PROVIDER_FAULTS`: a double tap, a capture for nothing, an over-capture, a hold never released, a payment timeout), each with the payment finding it must get |
| Evidence twins | verifier (`scenarios`) | Behaviours that put identical frames on the wire in a protocol version, card tokens aside. When their domains differ, the only correct answer is Unknown |
| Expected answer | verifier (`scenarios`) | What a correct attribution says for a failed attempt: its true domain, or Unknown when it has an evidence twin in another domain |
| Battery site | verifier (`scenarios`) | A simulated charger behind an on-site battery that a small grid connection refills (`power-limited`). When the battery runs low, new drivers are turned away (`siteDepleted`). The pipeline is never told which chargers these are |
| Unknown floor | verifier (`scenarios`) | The share of failed attempts whose expected answer is Unknown; a correct attribution can't answer Unknown less often |
| Evidence | all | The charger-event `seq`s (and, behind them, the raw frames) that justify a decision |
| Acknowledged frame | gateway | A mirrored record written and fsynced to the WAL (ADR 0007) |
| Feed | open-data-ingestion | One public open-data source under a neutral ID: a UK operator's OCPI endpoint (`uk-1`…) or an EU national access point's DATEX II publications (`fi-1`). Reports never name or rank operators (ADR 0014, ADR 0017) |
| Poll cause | open-data-ingestion | What a poll's outcome proves: Ok; NotReached (it never left our network: ours); Refused (the feed answered with an error or an unusable body); Uncertain (a timeout or a dropped connection) |
| Backing off | open-data-ingestion | The collector waiting longer after failed polls, doubling up to 6 h (ADR 0014); each poll states until when (`backoffUntil`). Unobserved time spent waiting after a refusal is unclear, not the feed's |
| Issue onset | open-data-ingestion | A data-quality issue the first time it appears; the feed's state raises each issue once |
| Feed format | open-data-ingestion | How a feed publishes, and so which anti-corruption layer reads it: OCPI 2.2.1 Locations, or DATEX II 3.7 with the AFIR profile (a status publication and a table publication, joined on site and charging point) |
| Reused document | open-data-ingestion | A slow-changing document a poll didn't request but used, read by an earlier poll (the DATEX II table, read hourly). The log lists it, marked reused, so every fact can be traced to the bodies it came from |
| Poll | open-data-ingestion | One read of every page of a feed: complete, partial (stopped early) or failed. A failed poll whose request never left this machine (no DNS answer, no route) is *unreached* and does not back off (ADR 0018) |
| Published status | open-data-ingestion | The status a feed gives an EVSE, in OCPI's nine words. OCPI values are read exactly, and DATEX II's camel-case nine map one to one; anything else, including DATEX II's other five values, is kept as *unrecognised* with its raw text |
| Status observation | open-data-ingestion | A published status that changed, or was seen for the first time, with the feed's own timestamp |
| Data-quality issue | open-data-ingestion | A way a feed breaks its own rules: a non-OCPI status or envelope; a missing, unreadable or future timestamp; a status change without a new timestamp; a duplicate EVSE; an unreadable record |
| Freshness | open-data-ingestion | How old a feed's own EVSE timestamps were when it was read |
| Relay / publish checkpoint | open-data-ingestion | The relay publishes the poll log's facts as `status-observations.v1` afterwards, at least once and in order; the checkpoint records the newest `seq` published and the topic (by id) it went to (ADR 0016) |
| Payment fact | payment-assurance (consumed) | One thing a payment provider did to a hold (`payment-events.v1`): `HoldPlaced`, `HoldIncreased`, `Captured`, `HoldReleased` or `Refunded`, in minor units of an ISO 4217 currency. Never card data |
| Hold | payment-assurance | Every payment fact with one payment reference: the money set aside for one charge, and what happened to it |
| Payment reference | payment-assurance | The provider's opaque identifier for a hold (`paymentRef`). Not a card number, not a session |
| Authorised · captured · released · refunded · open | payment-assurance | Money the card agreed to (placed plus increases); taken; given back before it was taken; given back after; still held (authorised less captured and released, never below zero). Minor units, never floats |
| Excess · overrun | payment-assurance | Captured beyond authorised; captured and released together beyond authorised. Overrun keeps the books whole: authorised + overrun = captured + released + open |
| Anchor | payment-assurance | When a hold began: its `HoldPlaced`, or its earliest fact if that never came |
| Hold match | payment-assurance | The attempt a hold paid for: by token hash within 10 minutes of the attempt's start, else by an attempt active on the same EVSE at the anchor, else none |
| Settle deadline | payment-assurance | When a hold must be settled: the driver stopped charging (session end, or the attempt's decision when there is no session) plus 15 minutes; an unmatched hold's anchor plus 60 minutes. Not due while the attempt is open or the session runs |
| Payment finding | payment-assurance (published) | One hold's verdict (`payment-findings.v1`): `DoubleHold`, `ChargedForFailedAttempt`, `CaptureExceedsHold` or `StaleHold`, with a recommendation and evidence. At most one per hold. Not a *failure*, which is diagnostics' word |
| Recommendation | payment-assurance | The refund and the release, in minor units, that would put the driver right. Advice only: payment-assurance never moves money (ADR 0015) |
| Finding status | payment-assurance | `Open` while the recommendation is not zero; `Resolved` once the money came back; `Withdrawn` once no rule applies. A finding is never deleted |
| Tick | payment-assurance | The pipeline's clock moving a quiet station forward, so its holds fall due without new events. It decides what is due, never what is pruned |
| Station payments | payment-assurance | The `StationPayments` aggregate: one station's holds, attempts, sessions and findings (ADR 0015) |
