import type { PortTime } from '../../domain/uptime.ts';

/** Day buckets in [fromDay, toDay), as YYYY-MM-DD. */
export type DayRange = { readonly fromDay: string; readonly toDay: string; readonly chargerId?: string };

export type PortStateView = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly state: 'Up' | 'Down' | 'Offline' | 'Unknown';
  readonly reported: string | null;
  readonly since: string;
};

export interface HealthReadModel {
  portTime(range: DayRange): Promise<PortTime>;
  portTimeByCharger(
    range: DayRange,
  ): Promise<readonly { readonly chargerId: string; readonly time: PortTime }[]>;
  portTimeByDay(range: DayRange): Promise<readonly { readonly day: string; readonly time: PortTime }[]>;
  portStates(chargerId?: string): Promise<readonly PortStateView[]>;
}
