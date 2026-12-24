import type { PortTime } from '../../domain/uptime.ts';

/** Day buckets in [fromDay, toDay), as YYYY-MM-DD. */
export type DayRange = { readonly fromDay: string; readonly toDay: string; readonly chargerId?: string };

/** Instants in [from, to), ISO 8601. */
export type InstantRange = { readonly from: string; readonly to: string; readonly chargerId?: string };

/**
 * One port's outage segment (ADR 0023): `endedAt`, `endedSeq` and `next` are null while it is open.
 * `previous` is the state the port came from; another outage state means it continues a longer outage.
 */
export type OutageSegmentView = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly state: 'Down' | 'Offline';
  readonly stationWide: boolean;
  readonly previous: 'Up' | 'Down' | 'Offline' | 'Unknown';
  readonly startedAt: string;
  readonly startedSeq: number;
  readonly endedAt: string | null;
  readonly endedSeq: number | null;
  readonly next: 'Up' | 'Down' | 'Offline' | 'Unknown' | null;
};

export type PortTimeAndOutages = {
  readonly ports: readonly { readonly chargerId: string; readonly evseId: number; readonly time: PortTime }[];
  readonly segments: readonly OutageSegmentView[];
};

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
  /** Per port, by charger (code-unit order) then EVSE. */
  portTimeByPort(
    range: DayRange,
  ): Promise<readonly { readonly chargerId: string; readonly evseId: number; readonly time: PortTime }[]>;
  /** Segments that overlap [from, to), by charger (code-unit order), EVSE, then start. */
  outageSegments(range: InstantRange): Promise<readonly OutageSegmentView[]>;
  /**
   * Per-port time over the days and the segments overlapping them, read from one snapshot, so a
   * segment closed between two reads can't be paired with port time from before it closed.
   */
  portTimeAndOutages(range: DayRange): Promise<PortTimeAndOutages>;
  portStates(chargerId?: string): Promise<readonly PortStateView[]>;
}
