import { neviUptime, type PortTime } from '../../domain/uptime.ts';
import type { DayRange, HealthReadModel, InstantRange } from '../ports/health-read-model.ts';

export type UptimeSummary = { readonly time: PortTime; readonly uptimePct: number | null };
const summarise = (time: PortTime): UptimeSummary => ({ time, uptimePct: neviUptime(time) });

export const healthQueries = (rm: HealthReadModel) => ({
  fleet: async (range: DayRange) => summarise(await rm.portTime(range)),
  byCharger: async (range: DayRange) =>
    (await rm.portTimeByCharger(range)).map((r) => ({ chargerId: r.chargerId, ...summarise(r.time) })),
  byDay: async (range: DayRange) =>
    (await rm.portTimeByDay(range)).map((r) => ({ day: r.day, ...summarise(r.time) })),
  byPort: async (range: DayRange) =>
    (await rm.portTimeByPort(range)).map((r) => ({
      chargerId: r.chargerId,
      evseId: r.evseId,
      ...summarise(r.time),
    })),
  /** Outage segments overlapping [from, to) (ADR 0023). */
  outages: (range: InstantRange) => rm.outageSegments(range),
  /** Per-port time and the segments overlapping the days, from one snapshot: what the NEVI pack reads. */
  portTimeAndOutages: (range: DayRange) => rm.portTimeAndOutages(range),
  portStates: (chargerId?: string) => rm.portStates(chargerId),
});
export type HealthQueries = ReturnType<typeof healthQueries>;
