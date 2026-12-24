import type { SessionPowerView, SupplyVerdict } from '@csp/charger-health';
import type { ManifestEntry } from '../fleet.ts';

/** The session fields the grader needs; charger-health's session power view has them all. */
export type ObservedSession = Pick<
  SessionPowerView,
  'chargerId' | 'evseId' | 'startedAt' | 'supply' | 'meanOfferedW' | 'referenceW' | 'endedAt'
>;

type Tally = Record<SupplyVerdict, number>;
const tally = (): Tally => ({ Full: 0, Limited: 0, Depleting: 0, Exhausted: 0, Unknown: 0 });

export type PowerGrade = {
  readonly sessions: number;
  /** Verdicts at chargers behind an on-site battery, and at chargers on the grid alone. */
  readonly battery: Tally;
  readonly grid: Tally;
  /** Drivers a drained battery turned away (\`siteDepleted\`), and how many of their sessions were Exhausted. */
  readonly turnedAway: number;
  readonly turnedAwayExhausted: number;
  /** What the rest were judged, when not Exhausted: a miss, explained by the spec (§6). */
  readonly turnedAwayOther: Tally;
  /** Depleting or Exhausted at a charger with no battery: a pattern that isn't there. */
  readonly falsePatterns: number;
  /** The offered-power ratio at each kind of site. */
  readonly ratio: { readonly battery: number | null; readonly grid: number | null };
};

/**
 * Grades charger-health's power summaries against the simulation's truth: which chargers run off a
 * battery (\`ChargerPlan.battery\`) and which drivers one turned away. The pipeline sees neither.
 */
export const gradePowerSignals = (
  manifest: readonly ManifestEntry[],
  batteryChargers: ReadonlySet<string>,
  sessions: readonly ObservedSession[],
): PowerGrade => {
  const battery = tally();
  const grid = tally();
  const weighted = { battery: [0, 0], grid: [0, 0] };
  let falsePatterns = 0;
  for (const s of sessions) {
    const site = batteryChargers.has(s.chargerId) ? 'battery' : 'grid';
    (site === 'battery' ? battery : grid)[s.supply] += 1;
    if (site === 'grid' && (s.supply === 'Depleting' || s.supply === 'Exhausted')) falsePatterns++;
    if (s.startedAt !== null && s.meanOfferedW !== null && s.referenceW !== null && s.referenceW > 0) {
      const ms = Date.parse(s.endedAt) - Date.parse(s.startedAt);
      const w = weighted[site];
      w[0] = (w[0] ?? 0) + s.meanOfferedW * ms;
      w[1] = (w[1] ?? 0) + s.referenceW * ms;
    }
  }
  const turned = manifest.filter((m) => m.behavior === 'siteDepleted');
  const turnedAwayOther = tally();
  let turnedAwayExhausted = 0;
  for (const m of turned) {
    const [from, to] = [Date.parse(m.from), Date.parse(m.to)];
    const s = sessions.find(
      (x) =>
        x.chargerId === m.chargerId &&
        x.evseId === m.evseId &&
        x.startedAt !== null &&
        Date.parse(x.startedAt) >= from &&
        Date.parse(x.startedAt) <= to,
    );
    if (s?.supply === 'Exhausted') turnedAwayExhausted++;
    else turnedAwayOther[s?.supply ?? 'Unknown'] += 1;
  }
  const ratio = (w: number[]) => ((w[1] ?? 0) === 0 ? null : (w[0] ?? 0) / (w[1] ?? 1));
  return {
    sessions: sessions.length,
    battery,
    grid,
    turnedAway: turned.length,
    turnedAwayExhausted,
    turnedAwayOther,
    falsePatterns,
    ratio: { battery: ratio(weighted.battery), grid: ratio(weighted.grid) },
  };
};
