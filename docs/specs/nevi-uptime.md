# Metric spec: reported port uptime (NEVI formula)

- Status: **v1, in force** · 2026-12-22
- Code: [`modules/charger-health/src/domain/uptime.ts`](../../modules/charger-health/src/domain/uptime.ts) (formula), [`station-health.ts`](../../modules/charger-health/src/domain/station-health.ts) (time accrual)
- Owner: `charger-health`
- Regulation: 23 CFR 680.116(b), checked 2026-12-22

"Uptime" means this formula and nothing else (glossary). It is what an operator reports. The product
shows it next to FTCSR ([metric-ftcsr.md](metric-ftcsr.md)) to expose the gap between the two.

## 1. The regulation

Each port must average **above 97%** uptime per year:

```
µ = ((525,600 − (T_outage − T_excluded)) / 525,600) × 100
```

- `525,600` is the minutes in a year.
- `T_outage` is the minutes the port was not operational.
- `T_excluded` is outage minutes in a permitted category: utility interruption, vehicle fault, scheduled maintenance, vandalism, natural disaster, hours outside operation. It counts only if the operator can show the port would otherwise have worked.

A port is "up" when its hardware and software are online and it can dispense electricity.

## 2. How v1 measures it from OCPP

Every port (EVSE) is in exactly one state at every millisecond:

| State | Meaning, from charger events |
|---|---|
| `Up` | Charger connected, and the port's last reported status is `Available`, `Occupied` or `Reserved`. |
| `Down` | Charger connected, and the port (or the whole station, EVSE 0) last reported `Faulted` or `Unavailable`. |
| `Offline` | The charger's connection to the CSMS is closed. A status message also proves the link is up. |
| `Unknown` | Before the port's first status report. Outside the measured period. |

For a period, generalising the year to any window:

```
total     = up + down + offline                    (unknown excluded)
outage    = down + offline
counted   = outage − min(excluded, outage)
uptime %  = (total − counted) / total × 100        null when total = 0
```

Offline time counts as outage. A port the CSMS can't reach can't be started.

## 3. Invariants

- **Conservation:** for every port and every UTC day, `up + down + offline + unknown = elapsed`. Time is split at UTC midnight, so daily buckets add up exactly (contract test `health-store.contract.ts` crosses midnight).
- **Time only moves forward:** a late, offline-queued event changes state from the time it is applied, never retroactively. That is conservative for operators, because it can't erase recorded downtime.
- **At most once:** each charger event is applied once (a `lastSeq` high-water mark).
- **One timeline:** all times are on the charger's clock, as normalised by `ocpp-ingestion` (its invariant 6). Without that, one event dated by the gateway's clock could push a port's clock into the future and freeze its accrual. This happened in the first live run and is now fixed and property-tested.

## 4. What v1 does not do yet

- **Exclusions are always 0.** The `excluded_ms` column and the formula exist. Assigning a permitted category *with evidence* is the `compliance` context's job (M2). Until then, reported uptime is the unexcluded figure, which is the conservative one.
- **"Up" is reported, not proven.** A port that reports `Available` but fails every attempt counts as up. That is deliberate: it is the operator's number. The gap to FTCSR is the product's point. Detecting it per port (status-truth) is M2.
- **Operating hours** are assumed 24/7.
- **Annualisation:** the API reports any `[from, to)` window. A NEVI filing needs the calendar year per port, which is a reporting concern for `compliance`.
