# compliance

Bounded context · **supporting domain** · owner: compliance team (CODEOWNERS)

## Purpose

Applies each region's rules to the facts other contexts measure. Each rule is a **rule pack**: a
versioned, pure policy with its own spec and hand-computed fixtures. Compliance models the
regulation faithfully and isn't clever: where two official texts disagree, it reports both,
labelled.

| Pack | Measures | Spec |
|---|---|---|
| `uk-pcpr-2023-reg7@v1` | Rapid-network reliability from EVSE status time, by regulation 7(3) and by the guidance's formula; access hours only | [`uk-reliability.md`](../../docs/specs/uk-reliability.md) |
| `eu-afir-art20-data@v1` | How much of the status time a feed gives answers AFIR's two status questions (does it work, is it free). Status only: it doesn't measure the ad hoc price or the one-minute freshness, so 100% isn't complete dynamic data | [`eu-afir-data.md`](../../docs/specs/eu-afir-data.md) |

The US NEVI pack follows once uptime with evidenced exclusions exists (design doc 0002 §6).

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Rule pack | A versioned, pure policy for one regulation (`<region>-<law>@vN`); every report names it |
| Network | One operator's rapid charge points; for UK open data, one feed |
| Rapid charge point | 50 kW or above (UK regulation 2), assessed per EVSE |
| Working / Ineligible / Not working | Regulation 7's classes: available, charging, reserved / unknown, blocked / inoperative, out of order |
| Not covered | Planned or removed: not named by regulation 7, exempt under the guidance |
| Access hours | When the site is open; UK reliability is assessed only then (regulation 7(5)) |
| Completeness (AFIR) | Time with a status that answers both "does it work?" and "is it free?", over observed time |
| Coverage | Observed time over observed + unobserved, shown next to every figure |

## Events

- **Consumes** no topic directly. It reads `charger-health`'s status time through that context's
  public query (`statusTimeQueries`), as a **Conformist**: it takes the upstream model as it is,
  and its `StatusInterval` type matches the upstream result shape exactly.
- **Publishes** nothing yet. Anonymised reports arrive with the report job (slice 2c).

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `StatusTimeSource` | outbound (query) | `charger-health`'s `statusTimeQueries`, passed in by the composition root |
| `complianceQueries` | query | the report job (slice 2c) |

## Invariants

1. Every millisecond in scope is in exactly one class (property tests, both packs).
2. The UK law figure never reads lower than the guidance figure, and the guidance figure equals
   the regulator's formula (property test).
3. A figure with nothing to divide by is absent, never 0% or 100%.
4. A report always carries its pack version, the feed's gap count, how far status time is settled,
   and the coverage.

## Tests

`test/domain`: the worked example in each spec as a test, the classification tables, UK local time
(BST changes, the skipped and repeated hours) and access hours, plus properties over generated
status time. `test/application`: `status-observations.v1` records through `charger-health`'s real
status time into both packs.
