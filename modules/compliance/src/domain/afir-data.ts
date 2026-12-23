import type { PublishedStatus, StatusInterval, TimeWindow } from './status-time.ts';

/**
 * AFIR (Regulation (EU) 2023/1804) Article 20 and Implementing Regulation (EU) 2025/655: operators
 * publish dynamic data per recharging point, its operational status (operational or not) and its
 * availability (in use, reserved or not in use), within a minute of a change. AFIR sets no
 * reliability target, so this pack measures the data, not the chargers. Spec:
 * `docs/specs/eu-afir-data.md`.
 */
export type AfirDataPack = { readonly version: 'eu-afir-art20-data@v1' };

export const EU_AFIR_ART20_DATA_V1: AfirDataPack = { version: 'eu-afir-art20-data@v1' };

/**
 * `Complete`: the status answers both questions. Available, charging and reserved are operational,
 * with their availability; inoperative, out of order, planned and removed are not operational, and
 * availability doesn't apply. Blocked says the point can't be reached, not whether it works;
 * unknown and unrecognised values say neither.
 */
export type AfirDataClass = 'Complete' | 'Blocked' | 'Unknown' | 'Unrecognised';

export const afirDataClass = (s: PublishedStatus): AfirDataClass => {
  if (s.kind === 'Unrecognised') return 'Unrecognised';
  switch (s.status) {
    case 'Blocked':
      return 'Blocked';
    case 'Unknown':
      return 'Unknown';
    default:
      return 'Complete';
  }
};

export type AfirData = {
  readonly pack: AfirDataPack['version'];
  readonly window: TimeWindow;
  readonly evses: number;
  readonly timeMs: {
    readonly complete: number;
    readonly blocked: number;
    readonly unknown: number;
    readonly unrecognised: number;
    readonly unobserved: number;
  };
  /** Time with both dynamic fields readable ÷ observed time. */
  readonly completeness: number | null;
  /** Observed ÷ (observed + unobserved). */
  readonly coverage: number | null;
  /**
   * The one-minute update duty can't be checked by a collector that polls every few minutes, and
   * the feeds' own timestamps aren't reliable enough to stand in (see the spec).
   */
  readonly freshness: 'NotMeasurable';
};

const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);

/** The part of an interval this pack assesses: all of it inside the window, for every EVSE. */
export const afirAssessedParts = (i: StatusInterval, window: TimeWindow): readonly TimeWindow[] => {
  const from = Math.max(i.from, window.from);
  const to = Math.min(i.to, window.to);
  return to > from ? [{ from, to } as TimeWindow] : [];
};

/** Pure: measures one feed's dynamic data over a window, for every EVSE it publishes. */
export const assessAfirData = (
  intervals: readonly StatusInterval[],
  window: TimeWindow,
  pack: AfirDataPack,
): AfirData => {
  const t = { complete: 0, blocked: 0, unknown: 0, unrecognised: 0, unobserved: 0 };
  const evses = new Set<string>();
  for (const i of intervals) {
    const ms = Math.min(i.to, window.to) - Math.max(i.from, window.from);
    if (ms <= 0) continue;
    evses.add(i.evseKey);
    if (i.status === null) {
      t.unobserved += ms;
      continue;
    }
    switch (afirDataClass(i.status)) {
      case 'Complete':
        t.complete += ms;
        break;
      case 'Blocked':
        t.blocked += ms;
        break;
      case 'Unknown':
        t.unknown += ms;
        break;
      case 'Unrecognised':
        t.unrecognised += ms;
        break;
    }
  }
  const observed = t.complete + t.blocked + t.unknown + t.unrecognised;
  return {
    pack: pack.version,
    window,
    evses: evses.size,
    timeMs: t,
    completeness: ratio(t.complete, observed),
    coverage: ratio(observed, observed + t.unobserved),
    freshness: 'NotMeasurable',
  };
};
