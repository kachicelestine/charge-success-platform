# Compliance spec: UK regulation 7 reliability

- Status: **v1 (`uk-pcpr-2023-reg7@v1`), in force** · 2026-12-23
- Code: [`uk-reliability.ts`](../../modules/compliance/src/domain/uk-reliability.ts),
  [`uk-local-time.ts`](../../modules/compliance/src/domain/uk-local-time.ts) (access hours)
- Owner: `compliance`
- Input: status time from `charger-health` ([spec](status-time.md)), taken as it is
- Sources, read on 2026-12-23:
  - [The Public Charge Point Regulations 2023, regulation 7](https://www.legislation.gov.uk/uksi/2023/1168/regulation/7/made)
    and [regulation 2](https://www.legislation.gov.uk/uksi/2023/1168/regulation/2/made) (definitions),
    as made
  - [Public Charge Point Regulations 2023 guidance](https://www.gov.uk/government/publications/the-public-charge-point-regulations-2023-guidance/public-charge-point-regulations-2023-guidance#reliability),
    GOV.UK, updated 21 October 2024
  - [When do the clocks change?](https://www.gov.uk/when-do-the-clocks-change), GOV.UK: forward at
    1 am on the last Sunday in March, back at 2 am on the last Sunday in October (seen in a search
    result on 2026-12-23, not opened in the browser)

Regulation 7 requires a charge point operator's network of rapid charge points to be reliable, on
average, for 99% of the time in each calendar year. This pack measures that from the EVSE statuses
the operator publishes as open data. It doesn't decide whether an operator complies: the legal
measure is a calendar year of the operator's own data, and OPSS, the enforcement authority, judges
exemptions on evidence. What it gives is the same measure over whatever window was observed, with
the coverage next to it.

## 1. What the texts say

- **Network** (regulation 2): all the rapid charge points one operator owns or operates. A UK feed
  is one operator's OCPI endpoint, so one feed is one network.
- **Rapid charge point** (regulation 2): a public charge point with a power of 50 kW or above. The
  guidance applies reliability to each EVSE, not to each cabinet.
- **Reliable** (regulation 7(3)): *working*, shown by a status of available, charging or reserved;
  or *ineligible for measurement*, shown by unknown or blocked.
- **Not reliable** (regulation 7(4)): *not working*, shown by inoperative or out of order.
- **Access hours** (regulation 7(5)): where a charge point can be used only at certain hours,
  reliability is assessed only in those hours.
- **The guidance's formula** removes exempt time instead of counting it as reliable:
  `((M − mean time exempt) − mean downtime) ÷ (M − mean time exempt) × 100`. Here M is the minutes
  in a year; the means are totals divided by the number of charge points. Its exempt statuses are
  blocked, planned, removed and unknown, each needing evidence in the annual report.

The two texts differ on unknown and blocked time. Unknown time is exactly what an operator's
outage can look like from outside, so the difference matters. This pack reports both, labelled,
and never picks one.

## 2. Rules (v1)

1. **Scope.** Time of an EVSE whose published power is 50 kW or more. An EVSE with no published
   power (or no description yet) is left out and counted as *power unknown*; below 50 kW, it isn't
   counted at all.
2. **Access hours.** Only time inside the published hours is assessed; the rest is counted as
   *outside hours*. Weekly hours are in UK local time. That is GMT, or BST (UTC+1) from 01:00 UTC on
   the last Sunday of March to 01:00 UTC on the last Sunday of October. The arithmetic is pure, so
   the result doesn't depend on the machine's time zone. A wall-clock time skipped in spring reads
   as GMT; a time repeated in autumn reads as its first occurrence. Hours that aren't published are
   read as always open: unpublished hours can't restrict the assessment.
3. **Classes.** In scope and in hours, each status falls in one class:

   | Class | Statuses | Regulation 7 | Guidance |
   |---|---|---|---|
   | Working | Available, Charging, Reserved | reliable | up |
   | Ineligible | Unknown, Blocked | **reliable** (7(3)(b)) | **exempt** |
   | Not working | Inoperative, OutOfOrder | not reliable | down |
   | Not covered | Planned, Removed | not named; left out | exempt |
   | Unrecognised | a value outside OCPI's nine | left out | left out |
   | Unobserved | the collector didn't see the feed | left out | left out |

4. **Figures**, time-weighted over every rapid EVSE of the network:
   - **Law** = (working + ineligible) ÷ (working + ineligible + not working).
   - **Guidance** = working ÷ (working + not working). With M the classified time, this is the
     guidance's formula: the number of charge points divides both sides of it, so it cancels.
   - **Reliable only because ineligible** = ineligible ÷ (working + ineligible). This is the share of
     the law's figure that rests on unknown or blocked statuses.
   - **Coverage** = observed ÷ (observed + unobserved), over rapid time in hours.
   - A figure whose denominator is zero is absent, never 0% or 100%.
5. **The law never reads lower than the guidance**: (a − d) ÷ a ≥ (a − e − d) ÷ (a − e) whenever
   the exempt time e ≥ 0. A property test checks it, and checks that the guidance figure equals the
   regulator's formula.
6. **Every millisecond is accounted for.** In the window, rapid time = working + ineligible + not
   working + not covered + unrecognised + unobserved + outside hours (property test).

## 3. Worked example (a test)

One feed, Monday 21 December 2026, 08:00–18:00 UTC (GMT, so local time equals UTC):

| EVSE | Power | Hours | Published |
|---|---|---|---|
| A | 150 kW | always | Available 08–16, OutOfOrder 16–17, unobserved 17–18 |
| B | 50 kW | Mondays 10:00–16:00 | Unknown 08–12, Charging 12–18 |
| C | 22 kW | always | Inoperative 08–18 |
| D | not published | always | Available 08–18 |
| E | 350 kW | not published | Planned 08–10, Blocked 10–11, `WORKING` 11–12, Reserved 12–18 |

- C is not rapid. D's 10 hours are *power unknown*.
- B is assessed 10:00–16:00 only: Unknown 2 h, Charging 4 h; 4 h *outside hours*.
- Working = 8 (A) + 4 (B) + 6 (E) = **18 h**. Ineligible = 2 (B) + 1 (E) = **3 h**. Not working =
  **1 h** (A). Not covered = 2 h (E planned). Unrecognised = 1 h. Unobserved = 1 h (A).
- Check: 18 + 3 + 1 + 2 + 1 + 1 + 4 = 30 h = 10 h for each of A, B and E.
- **Law** = 21 ÷ 22 = **95.45%**. **Guidance** = 18 ÷ 19 = **94.74%**. With the regulator's
  formula: exempt = 3 + 2 = 5 h, M = 24 h, ((24 − 5) − 1) ÷ (24 − 5) = 18 ÷ 19.
- Reliable only because ineligible = 3 ÷ 21 = 14.29%. Coverage = 25 ÷ 26 = 96.15%.

## 4. What this can't see

- **Exemptions on evidence.** The guidance exempts planned maintenance or an outage outside the
  operator's control only with evidence, and OPSS decides. Open data carries no evidence, so the
  guidance figure takes the statuses at their word.
- **Contactless payment.** A broken card reader counts as downtime under the guidance, but a feed
  shows it only if the operator sets the status. This pack can't see it otherwise.
- **The 30-second rule.** Statuses are polled every 5 to 15 minutes, so a change is placed up to one
  interval late (the [status-time spec](status-time.md), rule 3). Over many changes the shares are
  not pushed one way, but a short outage between two polls is invisible.
- **Our own gaps.** Unobserved time is left out of both figures and shown as coverage. Whose fault a
  gap was is the data-quality report's question.
- **Exceptional hours.** OCPI's exceptional openings and closings aren't read yet; only the weekly
  pattern is.

## 5. Changing the rules

A change of reading, scope or formula is a new version (`uk-pcpr-2023-reg7@v2`) with its own
fixtures. Every report names the version it was computed with. If the regulation is amended, the
version follows the amended text, and older reports keep their version.
