import type { PublishedStatus, StatusInterval, TimeWindow } from './status-time.ts';
import { ukOpenParts } from './uk-local-time.ts';

/**
 * The Public Charge Point Regulations 2023, regulation 7: a charge point operator's network of rapid
 * charge points must be reliable, on average, 99% of the time in each calendar year. Spec:
 * `docs/specs/uk-reliability.md`.
 */
export type UkReliabilityPack = {
  readonly version: 'uk-pcpr-2023-reg7@v1';
  /**
   * Regulation 2: a rapid charge point has a power of 50 kW or above. A literal type, as is
   * `target`: the version names these rules, so different numbers need a new pack version.
   */
  readonly rapidKw: 50;
  /** Regulation 7(2): reliable for 99% of the time. */
  readonly target: 0.99;
};

export const UK_PCPR_2023_REG7_V1: UkReliabilityPack = {
  version: 'uk-pcpr-2023-reg7@v1',
  rapidKw: 50,
  target: 0.99,
};

/**
 * How the regulation reads each status. `Ineligible` (unknown, blocked) counts as reliable in
 * regulation 7(3); the guidance's formula takes it out of the measure instead. Regulation 7 doesn't
 * name planned or removed (`NotCovered`); the guidance exempts them. A value outside OCPI's nine
 * can't be classified by either.
 */
export type Reg7Class = 'Working' | 'Ineligible' | 'NotWorking' | 'NotCovered' | 'Unrecognised';

export const reg7Class = (s: PublishedStatus): Reg7Class => {
  if (s.kind === 'Unrecognised') return 'Unrecognised';
  switch (s.status) {
    case 'Available':
    case 'Charging':
    case 'Reserved':
      return 'Working';
    case 'Unknown':
    case 'Blocked':
      return 'Ineligible';
    case 'Inoperative':
    case 'OutOfOrder':
      return 'NotWorking';
    case 'Planned':
    case 'Removed':
      return 'NotCovered';
  }
};

/** Rapid charge points' time inside their access hours, by class, plus what was left out and why. */
export type UkReliabilityTime = {
  readonly working: number;
  readonly ineligible: number;
  readonly notWorking: number;
  readonly notCovered: number;
  readonly unrecognised: number;
  /** The collector didn't see the feed: no status, so neither reliable nor not. */
  readonly unobserved: number;
  /** Rapid, but outside the hours the site is open (regulation 7(5)). */
  readonly outsideHours: number;
  /** No published power, so whether the EVSE is rapid is unknown; not assessed. */
  readonly powerUnknown: number;
};

export type UkReliability = {
  readonly pack: UkReliabilityPack['version'];
  readonly window: TimeWindow;
  readonly target: number;
  /** EVSEs with any rapid time, and with any time of unknown power, in the window. */
  readonly evses: { readonly rapid: number; readonly powerUnknown: number };
  readonly timeMs: UkReliabilityTime;
  /** Regulation 7(3) and (4): (working + ineligible) ÷ (working + ineligible + not working). */
  readonly law: number | null;
  /** The guidance's formula: working ÷ (working + not working); exempt time is taken out. */
  readonly guidance: number | null;
  /** The part of the law's reliable time that counts only because the status was unknown or blocked. */
  readonly reliableOnlyIfIneligible: number | null;
  /** Observed ÷ (observed + unobserved), over rapid time inside access hours. */
  readonly coverage: number | null;
};

const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);

/**
 * The part of an interval this pack assesses: a rapid EVSE's time inside its access hours, clipped
 * to the window. Unobserved time is split by cause over exactly these parts.
 */
export const ukAssessedParts =
  (pack: UkReliabilityPack) =>
  (i: StatusInterval, window: TimeWindow): readonly TimeWindow[] => {
    const from = Math.max(i.from, window.from);
    const to = Math.min(i.to, window.to);
    const kw = i.description?.maxPowerKw ?? null;
    if (to <= from || kw === null || kw < pack.rapidKw) return [];
    return ukOpenParts(i.description?.accessHours ?? { kind: 'NotPublished' }, { from, to } as TimeWindow);
  };

/**
 * Pure: assesses one network's status time over a window. The network is one operator's feed. Shares
 * are time-weighted over every rapid EVSE: the guidance's means over charge points have the same
 * count above and below the line, so they reduce to these totals.
 */
export const assessUkReliability = (
  intervals: readonly StatusInterval[],
  window: TimeWindow,
  pack: UkReliabilityPack,
): UkReliability => {
  const t = {
    working: 0,
    ineligible: 0,
    notWorking: 0,
    notCovered: 0,
    unrecognised: 0,
    unobserved: 0,
    outsideHours: 0,
    powerUnknown: 0,
  };
  const rapid = new Set<string>();
  const powerUnknown = new Set<string>();
  for (const i of intervals) {
    const from = Math.max(i.from, window.from);
    const to = Math.min(i.to, window.to);
    if (to <= from) continue;
    const kw = i.description?.maxPowerKw ?? null;
    if (kw === null) {
      t.powerUnknown += to - from;
      powerUnknown.add(i.evseKey);
      continue;
    }
    if (kw < pack.rapidKw) continue;
    rapid.add(i.evseKey);
    const hours = i.description?.accessHours ?? { kind: 'NotPublished' as const };
    let open = 0;
    for (const p of ukOpenParts(hours, { from, to } as TimeWindow)) open += p.to - p.from;
    t.outsideHours += to - from - open;
    if (i.status === null) {
      t.unobserved += open;
      continue;
    }
    switch (reg7Class(i.status)) {
      case 'Working':
        t.working += open;
        break;
      case 'Ineligible':
        t.ineligible += open;
        break;
      case 'NotWorking':
        t.notWorking += open;
        break;
      case 'NotCovered':
        t.notCovered += open;
        break;
      case 'Unrecognised':
        t.unrecognised += open;
        break;
    }
  }
  const reliable = t.working + t.ineligible;
  const observed = reliable + t.notWorking + t.notCovered + t.unrecognised;
  return {
    pack: pack.version,
    window,
    target: pack.target,
    evses: { rapid: rapid.size, powerUnknown: powerUnknown.size },
    timeMs: t,
    law: ratio(reliable, reliable + t.notWorking),
    guidance: ratio(t.working, t.working + t.notWorking),
    reliableOnlyIfIneligible: ratio(t.ineligible, reliable),
    coverage: ratio(observed, observed + t.unobserved),
  };
};
