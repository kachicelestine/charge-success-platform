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
| `unobserved-cause@v1` | Whose doing a feed's unobserved time was: ours, the feed's, or unclear; never the feed's without a refusal | [`open-data-quality.md`](../../docs/specs/open-data-quality.md) |

The **open-data report** puts them together per feed, with data quality, and is anonymous by
construction: keyed labels in label order, sizes as bands, time only as shares. The US NEVI pack
follows once uptime with evidenced exclusions exists (design doc 0002 §6).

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
| Unobserved cause | Not polled or not reached (ours), refused (the feed's), backing off or unclear (unclear) |
| Feed label | `feed-` and 8 hex digits of a keyed HMAC of the feed ID; the key is never committed |
| Size band | An EVSE count as published: none, under 100, 100–999, 1,000–4,999, 5,000 or more |

## Events

- **Consumes** no topic directly. It reads `charger-health`'s status time through that context's
  public query (`statusTimeQueries`), and `open-data-ingestion`'s data quality and poll causes
  through `summariseDataQuality`, both as a **Conformist**: it takes the upstream models as they
  are, and its mirror types match the upstream result shapes exactly.
- **Publishes** the anonymised open-data report (Markdown and JSON), written by
  `apps/open-data-report`. No topic.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `StatusTimeSource` | outbound (query) | `charger-health`'s `statusTimeQueries`, passed in by the composition root |
| `DataQualitySource` | outbound (query) | `open-data-ingestion`'s `summariseDataQuality` over the poll log, wrapped by `apps/open-data-report` |
| `FeedLabeler` | outbound | `createHmacFeedLabeler` (HMAC-SHA256, `node:crypto`; refuses a key under 32 characters) |
| `openDataReport` | query | `apps/open-data-report`; `renderOpenDataReportMarkdown` renders its result |
| `complianceQueries` | query | one pack for one feed, for a caller such as the API (not wired yet) |

## Invariants

1. Every millisecond in scope is in exactly one class (property tests, both packs).
2. The UK law figure never reads lower than the guidance figure, and the guidance figure equals
   the regulator's formula (property test).
3. A figure with nothing to divide by is absent, never 0% or 100%.
4. A report always carries its pack version, the feed's gap count, the share of the window status
   time is settled for, and the coverage.
5. The unobserved causes add up to the pack's unobserved time, and a feed is never blamed without a
   refusal (property tests).
6. A published report holds no feed ID, no EVSE count and no instant but its window's bounds, and
   lists feeds in label order; two feeds under one label refuse the report (tests). Sources whose
   licence asks for credit are credited once, by the source's name, never a feed's operator.

## Tests

`test/domain`: the worked example in each spec as a test, the classification tables, UK local time
(BST changes, the skipped and repeated hours) and access hours, whose doing unobserved time was
(backing off included), plus properties over generated status time and polls. `test/application`:
`status-observations.v1` records through `charger-health`'s real status time into both packs, and
the open-data report's figures and anonymity. The report job's own test runs the whole chain over a
file log.
