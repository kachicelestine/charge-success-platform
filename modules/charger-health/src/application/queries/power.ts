import type { SupplyVerdict } from '../../domain/station-power.ts';
import type { PowerReadModel, SessionPowerFilter, SessionPowerView } from '../ports/power-read-model.ts';

export type PowerSummary = {
  readonly sessions: number;
  readonly bySupply: Readonly<Record<SupplyVerdict, number>>;
  /**
   * The offered-power ratio: power offered while charging against each station's most, weighted by
   * session length (Σ mean offer × duration ÷ Σ reference × duration). Null when no session had
   * readings. Never folded into FTCSR (power spec §6).
   */
  readonly offeredPowerRatio: number | null;
};

const VERDICTS: readonly SupplyVerdict[] = ['Full', 'Limited', 'Depleting', 'Exhausted', 'Unknown'];

/** Pure: the summary of a set of session summaries. */
export const summarisePower = (sessions: readonly SessionPowerView[]): PowerSummary => {
  const bySupply = Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<SupplyVerdict, number>;
  let offered = 0;
  let possible = 0;
  for (const s of sessions) {
    bySupply[s.supply] += 1;
    if (s.startedAt === null || s.meanOfferedW === null || s.referenceW === null || s.referenceW <= 0)
      continue;
    const ms = Date.parse(s.endedAt) - Date.parse(s.startedAt);
    if (ms <= 0) continue;
    offered += s.meanOfferedW * ms;
    possible += s.referenceW * ms;
  }
  return {
    sessions: sessions.length,
    bySupply,
    offeredPowerRatio: possible === 0 ? null : offered / possible,
  };
};

/** Query side of charger-health's power signals, for the API and reports. */
export const powerQueries = (rm: PowerReadModel) => ({
  sessions: (f: SessionPowerFilter) => rm.sessionPower(f),
  summary: async (f: Omit<SessionPowerFilter, 'limit'>): Promise<PowerSummary> =>
    summarisePower(await rm.sessionPower({ ...f, limit: Number.MAX_SAFE_INTEGER })),
});

export type PowerQueries = ReturnType<typeof powerQueries>;
