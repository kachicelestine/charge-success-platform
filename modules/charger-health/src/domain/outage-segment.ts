import type { Instant } from '@csp/shared-kernel';
import type { HealthEvent, PortState } from './station-health.ts';

/**
 * An outage segment: one port in one outage state, `Down` or `Offline`, from the charger event that
 * put it there to the one that took it out (ADR 0023). A port's segments never overlap, and they are
 * on the same clock as the uptime accruals, so a segment's length is exactly the outage time uptime
 * counted for it. Compliance reads them to decide which outage time a regulation lets an operator
 * exclude; charger-health only records them.
 */
export type OutageState = 'Down' | 'Offline';

export type OutageSegment = {
  readonly evseId: number;
  readonly state: OutageState;
  /** The whole station caused it: the connection dropped, or EVSE 0 reported a fault. */
  readonly stationWide: boolean;
  /** The state the port came from. Another outage state means this one continues a longer outage. */
  readonly previous: PortState;
  readonly startedAt: Instant;
  readonly startedSeq: number;
};

/** What one port state change does to the segments, in order: close the port's open one, open another. */
export type SegmentChange =
  | {
      readonly kind: 'Close';
      readonly evseId: number;
      readonly endedAt: Instant;
      readonly endedSeq: number;
      /** The state the port went to. */
      readonly next: PortState;
    }
  | { readonly kind: 'Open'; readonly segment: OutageSegment };

export const isOutage = (s: PortState): s is OutageState => s === 'Down' || s === 'Offline';

export const segmentChanges = (events: readonly HealthEvent[]): SegmentChange[] =>
  events.flatMap((e): SegmentChange[] => [
    ...(isOutage(e.from)
      ? [{ kind: 'Close' as const, evseId: e.evseId, endedAt: e.at, endedSeq: e.seq, next: e.to }]
      : []),
    ...(isOutage(e.to)
      ? [
          {
            kind: 'Open' as const,
            segment: {
              evseId: e.evseId,
              state: e.to,
              stationWide: e.stationWide,
              previous: e.from,
              startedAt: e.at,
              startedSeq: e.seq,
            },
          },
        ]
      : []),
  ]);
