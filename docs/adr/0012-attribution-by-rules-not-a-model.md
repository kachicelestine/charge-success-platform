# 0012 · Fault attribution by versioned rules, not a learned model

- Status: Accepted · 2026-12-23

## Context

`diagnostics` must say who each failed attempt belongs to: the car, the charger, the power or the
service, or Unknown with a reason. Its answers feed operator actions (a truck roll or not) and,
later, uptime exclusions, which an operator must be able to defend to a regulator. The design doc
(0002 §4.2) asks for an evidence bundle, a recorded policy version, and reclassification that only
appends.

Options:
1. **Versioned rules.** Ordered, written conditions over OCPP evidence: stop reasons, boot reasons,
   fault codes and suspension states.
2. **A learned classifier**, trained on labelled failures.
3. **Rules first, a model later** for the cases rules leave Unknown.

There is no real labelled data. The only labels are the simulator's, and the simulator and any rule
or model share an author (the ground-truth spec). A model trained on those labels would learn the
simulator's habits, including incidental ones, and report flattering accuracy.

## Decision

Rules (`AttributionPolicy`, `attribution/v1`), written in `docs/specs/fault-attribution.md`:
- **Pure and versioned.** Every case records the version that decided it. A rule change is a new
  version, so history is never silently rewritten.
- **First match wins, in a stated order.** The order encodes which evidence outranks which, for
  example power before a charger fault.
- **Unknown is an answer.** When the attempt's direct evidence doesn't name one side, the answer is
  Unknown with the reason. Errors are not symmetric, so v1 never picks the likelier side.
- **Each answer names its rule and its evidence**, so anyone can check it against the frames.

A model may come later only as a suggestion on cases the rules leave Unknown, never as the
decision, and only with real labelled data. That would need a new ADR.

## Consequences

- Every answer can be explained and audited. That is what an uptime exclusion needs.
- Rules can't use weak signals in combination. Cases a model might guess stay Unknown, which shows
  in the Unknown share and in recall. The design doc's targets (Unknown ≤ 10%, recall ≥ 80%) bound
  the cost.
- Rules can be tuned to the simulator. The guards: hidden labels, evidence twins, no rule keyed on
  incidental amounts, and the EVerest job (slice 6) as the outside check.
- Pattern rules across attempts (`confidence: pattern`), for example a whole site failing at once,
  are still rules. They come with the power signals in slice 4b.
