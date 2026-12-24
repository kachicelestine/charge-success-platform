import type { ChargerId, Instant } from '@csp/shared-kernel';
import type { HealthObservation, ReportedAvailability } from './observation.ts';
import { type PortTime, zeroTime } from './uptime.ts';

/**
 * StationHealth — one aggregate per station; PortHealth entities per EVSE (ADR 0008).
 *
 * Invariants:
 *  - Every elapsed millisecond of a port is accrued to exactly one state, so
 *    up + down + offline + unknown = elapsed, per port and per UTC day.
 *  - Time never runs backwards: a late (offline-queued) observation changes state from now on.
 *  - Each charger event is applied at most once (`lastSeq`).
 */
export type PortState = 'Up' | 'Down' | 'Offline' | 'Unknown';

export type PortHealth = {
  readonly evseId: number;
  readonly reported: ReportedAvailability | null;
  readonly state: PortState;
  readonly since: Instant;
};

export type StationHealth = {
  readonly chargerId: ChargerId;
  readonly version: number;
  readonly lastSeq: number;
  readonly online: boolean;
  /** Station-level (EVSE 0) fault or unavailability takes every port down. */
  readonly stationDown: boolean;
  readonly ports: readonly PortHealth[];
  readonly clock: Instant | null;
};

/** Time accrued to one port on one UTC day, ready for the read model. */
export type Accrual = { readonly evseId: number; readonly day: string; readonly time: PortTime };
export type HealthEvent = {
  readonly type: 'PortStateChanged';
  readonly evseId: number;
  readonly from: PortState;
  readonly to: PortState;
  readonly at: Instant;
  /** The charger event that changed it: the reference an evidence trail carries. */
  readonly seq: number;
  /** The whole station put the port in this state: the connection dropped, or EVSE 0 is down. */
  readonly stationWide: boolean;
};

export const emptyStationHealth = (chargerId: ChargerId): StationHealth => ({
  chargerId,
  version: 0,
  lastSeq: 0,
  online: false,
  stationDown: false,
  ports: [],
  clock: null,
});

const DAY = 86_400_000;
const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10);

const timeIn = (state: PortState, ms: number): PortTime => {
  switch (state) {
    case 'Up':
      return { ...zeroTime, upMs: ms };
    case 'Down':
      return { ...zeroTime, downMs: ms };
    case 'Offline':
      return { ...zeroTime, offlineMs: ms };
    case 'Unknown':
      return { ...zeroTime, unknownMs: ms };
  }
};

/** Splits [from, to) at UTC midnights so every day bucket is exact. */
export const accrue = (evseId: number, state: PortState, from: number, to: number): Accrual[] => {
  const out: Accrual[] = [];
  let t = from;
  while (t < to) {
    const next = Math.min(to, (Math.floor(t / DAY) + 1) * DAY);
    out.push({ evseId, day: dayOf(t), time: timeIn(state, next - t) });
    t = next;
  }
  return out;
};

const derive = (
  s: { online: boolean; stationDown: boolean },
  reported: ReportedAvailability | null,
): PortState => {
  if (!s.online) return 'Offline';
  if (reported === null) return 'Unknown';
  if (s.stationDown || reported === 'Faulted' || reported === 'Unavailable') return 'Down';
  return 'Up';
};

export type HealthResult = {
  readonly state: StationHealth;
  readonly accruals: readonly Accrual[];
  readonly events: readonly HealthEvent[];
};

export const applyHealthObservation = (state: StationHealth, obs: HealthObservation): HealthResult => {
  if (obs.seq <= state.lastSeq) return { state, accruals: [], events: [] };
  const now = Math.max(obs.at, state.clock ?? obs.at) as Instant;
  const accruals: Accrual[] = [];
  // 1. Close the open interval of every port up to `now`.
  let ports = state.ports.map((p) => {
    accruals.push(...accrue(p.evseId, p.state, p.since, now));
    return { ...p, since: now };
  });
  // 2. Apply the observation.
  let online = state.online;
  let stationDown = state.stationDown;
  switch (obs.kind) {
    case 'Connected':
      online = true;
      break;
    case 'Disconnected':
      online = false;
      break;
    case 'StatusReported':
      online = true; // a status message proves the link is up
      if (obs.evseId === 0)
        stationDown = obs.availability === 'Faulted' || obs.availability === 'Unavailable';
      else if (!ports.some((p) => p.evseId === obs.evseId)) {
        ports = [
          ...ports,
          { evseId: obs.evseId, reported: null, state: 'Unknown' as PortState, since: now },
        ].sort((a, b) => a.evseId - b.evseId);
      }
      if (obs.evseId !== 0)
        ports = ports.map((p) => (p.evseId === obs.evseId ? { ...p, reported: obs.availability } : p));
      break;
    case 'TimeAdvanced':
      break;
  }
  // 3. Re-derive every port's state.
  const events: HealthEvent[] = [];
  ports = ports.map((p) => {
    const next = derive({ online, stationDown }, p.reported);
    if (next !== p.state)
      events.push({
        type: 'PortStateChanged',
        evseId: p.evseId,
        from: p.state,
        to: next,
        at: now,
        seq: obs.seq,
        stationWide: next === 'Offline' || (next === 'Down' && stationDown),
      });
    return { ...p, state: next };
  });
  return {
    state: { ...state, lastSeq: obs.seq, online, stationDown, ports, clock: now },
    accruals: accruals.filter((a) => a.time.upMs + a.time.downMs + a.time.offlineMs + a.time.unknownMs > 0),
    events,
  };
};
