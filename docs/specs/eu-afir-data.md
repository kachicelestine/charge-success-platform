# Compliance spec: EU AFIR dynamic data

- Status: **v1 (`eu-afir-art20-data@v1`), in force** · 2026-12-23
- Code: [`afir-data.ts`](../../modules/compliance/src/domain/afir-data.ts)
- Owner: `compliance`
- Input: status time from `charger-health` ([spec](status-time.md)), taken as it is
- Sources, read on EUR-Lex on 2026-12-22 and summarised in [ADR 0017](../adr/0017-eu-afir-datex2-source.md):
  - [Regulation (EU) 2023/1804 (AFIR)](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32023R1804),
    Article 20
  - [Implementing Regulation (EU) 2025/655](https://eur-lex.europa.eu/eli/reg_impl/2025/655/oj/eng),
    Article 2 and its annex

AFIR sets data duties, not a reliability target. Operators must publish static and dynamic data
about their recharging points, freely, through national access points. Under the implementing
regulation, dynamic data is updated no later than one minute after a change. Its annex lists the
dynamic data per recharging point: the **operational status** (operational or not), the
**availability** (in use, reserved or not in use), and an ad hoc price. This pack measures how much
of that a feed actually gives. It says nothing about whether the chargers work.

## 1. Rules (v1)

1. **Scope.** Every EVSE the feed publishes, at any power and at any hour. AFIR's data duty has
   no access-hours rule.
2. **Classes.** Each observed status either answers both questions or doesn't:

   | Class | Statuses | Why |
   |---|---|---|
   | Complete | Available, Charging, Reserved | operational, with its availability |
   | Complete | Inoperative, OutOfOrder, Planned, Removed | not operational; availability doesn't apply |
   | Blocked | Blocked | the point can't be reached; whether it works isn't said |
   | Unknown | Unknown | neither question answered |
   | Unrecognised | a value outside OCPI's nine | can't be read |
   | Unobserved | the collector didn't see the feed | left out |

   The access point's DATEX II statuses reach this pack already translated into OCPI's words by
   `open-data-ingestion`'s anti-corruption layer ([ADR 0017](../adr/0017-eu-afir-datex2-source.md)).
3. **Figures:**
   - **Completeness** = complete ÷ observed time.
   - **Coverage** = observed ÷ (observed + unobserved).
   - **Freshness: not measurable.** The one-minute duty can't be checked by a collector that polls
     every 5 minutes. The feeds' own timestamps can't stand in: the Finnish access point gives none
     per charging point ([ADR 0017](../adr/0017-eu-afir-datex2-source.md)). The report says so rather
     than give a number.
   - **The ad hoc price** isn't in status time and isn't measured.
4. **Every millisecond is accounted for**: published time in the window = complete + blocked +
   unknown + unrecognised + unobserved (property test).

## 2. Worked example (a test)

The example in the [UK spec](uk-reliability.md), §3, read under this pack: five EVSEs, 08:00–18:00
UTC on 21 December 2026, every EVSE and every hour in scope.

| EVSE | Complete | Blocked | Unknown | Unrecognised | Unobserved |
|---|---|---|---|---|---|
| A | 9 h (Available 8, OutOfOrder 1) | | | | 1 h |
| B | 6 h (Charging) | | 4 h | | |
| C | 10 h (Inoperative) | | | | |
| D | 10 h (Available) | | | | |
| E | 8 h (Planned 2, Reserved 6) | 1 h | | 1 h | |
| **Total** | **43 h** | **1 h** | **4 h** | **1 h** | **1 h** |

Completeness = 43 ÷ 49 = **87.76%**. Coverage = 49 ÷ 50 = **98%**.

## 3. Changing the rules

A change of class or figure is a new version (`eu-afir-art20-data@v2`) with its own fixtures. A
freshness measure would need either a collector polling faster than once a minute or trustworthy
per-point timestamps, and would come as a new version.
