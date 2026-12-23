# Compliance spec: open-data quality and unobserved time

- Status: **v1 (`unobserved-cause@v1`), in force** · 2026-12-23
- Code: [`data-quality.ts`](../../modules/open-data-ingestion/src/application/queries/data-quality.ts)
  (poll causes, data quality), [`unobserved-cause.ts`](../../modules/compliance/src/domain/unobserved-cause.ts)
  (whose doing unobserved time was), [`open-data-report.ts`](../../modules/compliance/src/application/queries/open-data-report.ts)
  (the published report), [`apps/open-data-report`](../../apps/open-data-report/src/run.ts) (the job)
- Owners: `open-data-ingestion` (what each poll did), `compliance` (the rule and the report)
- Input: the collector's poll log ([ADR 0016](../adr/0016-poll-log-as-outbox.md)), replayed through
  status time ([spec](status-time.md)) and the region's rule pack
  ([UK](uk-reliability.md), [EU](eu-afir-data.md))

The rule packs measure only the time the collector saw a feed. On a laptop that sleeps through
power cuts, that can be half the time or less, so a reliability figure is honest only next to its
coverage and an account of the rest: was the feed unobserved because of us, or because of the feed?
This spec answers that, and never blames a feed without proof. It also defines the data-quality
measures and the rules that keep the published report anonymous.

## 1. What each poll did

`open-data-ingestion` gives every poll one cause, from its outcome and its failure text
(`<kind>: <detail>`, see `FetchProblem`):

| Poll | Cause | Whose |
|---|---|---|
| Complete | Ok | — |
| Failed and marked unreached ([ADR 0018](../adr/0018-unreached-polls-do-not-back-off.md)), or kind `Unreachable` | NotReached | ours |
| Kind `Network` naming `ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH` or `ENETDOWN` (logs from before ADR 0018) | NotReached | ours |
| Kind `Http`, `RateLimited`, `NotJson`, `NotLocations`, `NotDatex` or `Incomplete`, failed or partial | Refused | the feed's |
| Any other `Network` error (a connect timeout, a reset), `Timeout`, `TooLarge`, or no kind | Uncertain | unclear |

A rate limit counts as refused: the collector polls at the catalogue's interval, backs off after
failures and always honours `Retry-After` ([ADR 0014](../adr/0014-open-data-collection.md)).

## 2. Whose doing unobserved time was (v1)

1. **Reach.** Under status time v1, a complete read at time *t* observes the feed over
   [*t*, *t* + 30 min). So the polls that could have made an instant *u* observed are those in
   (*u* − 30 min, *u*].
2. **Cause of an unobserved instant**, from the polls in reach:

   | Polls in reach | Cause | Counted as |
   |---|---|---|
   | none, and the collector wasn't backing off | Not polled | ours: off, asleep, or waiting after its own network failed |
   | none, while backing off after a refused or uncertain poll | Backing off | unclear |
   | all not reached | Not reached | ours |
   | all refused | Refused | the feed's |
   | anything else: an uncertain poll, a mix, or a complete read beside a failure | Unclear | unclear |

   A complete read in reach of an unobserved instant means the two inputs disagree (facts lost
   upstream, or inputs from different runs), so that instant is unclear too.
3. **Backing off** is read from the collector's own schedule, not guessed. For each poll,
   `open-data-ingestion` counts failed polls in a row exactly as the feed's state does (a complete
   read resets the count; an unreached poll leaves it as it is) and states `backoffUntil`: the
   poll's end plus the longest delay the schedule allows (the interval doubling per failure, capped
   at 6 hours, plus 10% jitter, or `Retry-After` if longer). The collector was waiting on purpose
   until then, or until its next poll if that came sooner. After it, the collector should have
   polled and didn't, so the time is ours. A row made only of our own network failures states no
   backoff: a collector from before ADR 0018 backed off on those too, and that wait is ours.
   The report looks back one carry before its window for polls, and also takes the last poll before
   that when its backoff is still running: a `Retry-After` can be longer than any lookback, and
   that wait is not our downtime. Only that poll matters, because the next poll ends any earlier wait.
   One limit: the poll log doesn't record the interval in force, so the job takes it from today's
   catalogue for the whole log. If the interval changes during a measurement, report the periods
   either side of the change separately.
4. **Time** is EVSE-time over exactly the parts the region's pack assesses (UK: rapid EVSEs inside
   access hours; EU: every EVSE), so the causes add up to the pack's unobserved time. A property test
   checks this for generated inputs, along with two more: no refusal means nothing is the feed's,
   and turning a refusal into any other cause never adds to the feed's share.

## 3. Worked example (a test)

One UK feed, Monday 21 December 2026, 08:00–12:00 UTC: a rapid EVSE R and a 22 kW EVSE S, both open
all hours. Polls, every 15 minutes or so:

| 08:00 | 08:15 | 08:30 | 08:45 | 09:00 | 09:15 | 09:30 | 09:45–10:45 | 11:00 | 11:15 | 11:30 |
|---|---|---|---|---|---|---|---|---|---|---|
| Ok | not reached | not reached | refused | refused | refused | Ok | (asleep) | uncertain | Ok | Ok |

The 08:00 read observes the feed until 08:30 and the 09:30 read until 10:00, so the feed is
unobserved 08:30–09:30 and 10:00–11:15:

| Unobserved | Polls in reach | Cause | Minutes |
|---|---|---|---|
| 08:30–08:45 | 08:15, 08:30 not reached (08:00 is out of reach at 08:30) | Not reached | 15 |
| 08:45–09:00 | 08:30 not reached, 08:45 refused | Unclear | 15 |
| 09:00–09:30 | refused only | Refused | 30 |
| 10:00–11:00 | none; the last poll was complete, so no backoff | Not polled | 60 |
| 11:00–11:15 | 11:00 uncertain | Unclear | 15 |

Under regulation 7 only R counts: 135 unobserved minutes, of which 75 are ours (60 not polled, 15
not reached), 30 the feed's and 30 unclear. Under AFIR both EVSEs count, so each figure doubles.
A second test covers backing off: refusals whose stated backoffs run past the 30 minutes leave
gaps that are unclear up to each `backoffUntil` and ours after it.

## 4. Data quality

`summariseDataQuality` reads one feed's facts over the window:

- **Polls** by outcome (complete, partial, failed), by cause, and by failure kind; never by detail.
- **Issue onsets** by kind. The feed's state raises each issue once, when it appears, so a timestamp
  missing for a week counts once. The report divides them by the EVSEs listed.
- **EVSEs with issues**, and **EVSEs that vanished** (a complete poll stopped listing them), as
  shares of the EVSEs the last complete poll listed.
- **Feed timestamps**, from complete polls: the median of each poll's median age, and the mean share
  of EVSEs with no timestamp or one over a day old. These are context, not a fault: in OCPI an EVSE's
  timestamp marks its last change, so an old one may only mean nothing changed, and in DATEX II the
  timestamp is optional (the Finnish access point doesn't fill it, [ADR 0017](../adr/0017-eu-afir-datex2-source.md)).

## 5. The published report

Per feed: the region's pack (UK regulation 7 or EU AFIR data), the unobserved time by cause, and
data quality. It is anonymous by construction ([ADR 0014](../adr/0014-open-data-collection.md),
decision 5):

1. **Labels**: `feed-` and the first 8 hex digits of HMAC-SHA256(key, feed ID). The key comes from
   `REPORT_LABEL_KEY` (at least 32 characters), is never committed and has no default; the job
   refuses to run without it. One key gives the same labels in every report, so reports can be
   compared. If two feeds get one label, the report is refused.
2. **Order**: by label, never by a figure.
3. **Sizes** only as bands: none, under 100, 100–999, 1,000–4,999, 5,000 or more.
4. **Time** only as shares, to 4 decimal places. EVSE-time divided by the window is the network's
   size, so no absolute time is published. Counts are of polls (ours) and of facts lost upstream.
5. **Feeds not polled in the window** are counted, not listed.
6. **The input's completeness** is a share too: of the window, how much status time was settled
   for. Never the instant it was settled to, which can lie after the window and would show activity
   outside it.
7. **Sources** whose licence asks for it are credited once, at report level: the attribution, the
   licence and what the report changed (ADR 0017 decision 8). The credit names the source, such as a
   national access point that carries many operators, never a feed's operator.

What remains: with few feeds, region and size band narrow the field, and a reader who already
knows which operators publish open data may guess. The report names and ranks no one, and the bands
are wide.

The job reads the log and never writes to it, and it has no clock: the same log, key and window give
the same bytes (tested).

```
REPORT_LABEL_KEY=<32+ characters> pnpm --filter @csp/open-data-report start \
  --data <collector data folder> --from 2026-12-23T00:00:00Z --to 2026-12-30T00:00:00Z --out <folder>
```

## 6. How this was checked

- Worked examples and property tests as above. Mutation checks on the rule, the poll causes, the
  backoff and the report's anonymity: 26 deliberate faults, each caught by a test.
- On 2026-12-23, a dry run over a copy of 18 hours of the real log (5 feeds, 58,143 facts,
  replayed in about 2 seconds) was compared with a separate brute-force script. That script uses no
  project code: it re-derives the causes and the backoff from the raw facts at one-second steps.
  Coverage and every cause share agreed within 0.15 percentage points; the small differences come
  from the UK pack's access hours and EVSE weighting. Real figures are published once the collector
  has run for 7 days.

## 7. Changing the rules

The cause table, the reach, the backoff reading and the anonymity rules are versioned together as
`unobserved-cause@v1`. A change is a new version, with its own worked example, and a report states
the versions it used.
