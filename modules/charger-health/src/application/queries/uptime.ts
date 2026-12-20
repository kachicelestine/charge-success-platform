import { neviUptime, type PortTime } from '../../domain/uptime.ts';
import type { DayRange, HealthReadModel } from '../ports/health-read-model.ts';

export type UptimeSummary = { readonly time: PortTime; readonly uptimePct: number | null };
const summarise = (time: PortTime): UptimeSummary => ({ time, uptimePct: neviUptime(time) });

export const healthQueries = (rm: HealthReadModel) => ({
  fleet: async (range: DayRange) => summarise(await rm.portTime(range)),
  byCharger: async (range: DayRange) =>
    (await rm.portTimeByCharger(range)).map((r) => ({ chargerId: r.chargerId, ...summarise(r.time) })),
  byDay: async (range: DayRange) =>
    (await rm.portTimeByDay(range)).map((r) => ({ day: r.day, ...summarise(r.time) })),
  portStates: (chargerId?: string) => rm.portStates(chargerId),
});
export type HealthQueries = ReturnType<typeof healthQueries>;
