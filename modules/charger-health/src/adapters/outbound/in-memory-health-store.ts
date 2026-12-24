import { type ChargerId, err, Instant, ok, type Result } from '@csp/shared-kernel';
import type {
  DayRange,
  HealthReadModel,
  InstantRange,
  OutageSegmentView,
  PortStateView,
  PortTimeAndOutages,
} from '../../application/ports/health-read-model.ts';
import type {
  ConcurrencyConflict,
  HealthTransaction,
  HealthUnitOfWork,
} from '../../application/ports/health-store.ts';
import { type SegmentChange, segmentChanges } from '../../domain/outage-segment.ts';
import type { StationHealth } from '../../domain/station-health.ts';
import { addTime, type PortTime, zeroTime } from '../../domain/uptime.ts';

type Row = { chargerId: string; evseId: number; day: string; time: PortTime };
/** Code-unit order: the same as Postgres COLLATE "C", so both adapters sort identically. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class InMemoryHealthStore implements HealthUnitOfWork, HealthReadModel {
  readonly stations = new Map<ChargerId, StationHealth>();
  readonly rows = new Map<string, Row>();
  readonly states = new Map<string, PortStateView>();
  /** Outage segments by `chargerId|evseId|startedSeq`. */
  readonly segments = new Map<string, OutageSegmentView>();
  /** Per charger, the last seq the segments reflect (see `HealthTransaction.project`). */
  readonly marks = new Map<string, number>();

  async run<T, E>(work: (tx: HealthTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const stations = new Map<ChargerId, StationHealth>();
    const rows: Row[] = [];
    const states: PortStateView[] = [];
    const projected: {
      chargerId: string;
      changes: SegmentChange[];
      previousSeq: number;
      lastSeq: number;
    }[] = [];
    const tx: HealthTransaction = {
      loadHealth: async (id) => stations.get(id) ?? this.stations.get(id) ?? null,
      saveHealth: async (s, expected): Promise<Result<void, ConcurrencyConflict>> => {
        const current = stations.get(s.chargerId) ?? this.stations.get(s.chargerId);
        if ((current?.version ?? 0) !== expected)
          return err({ kind: 'ConcurrencyConflict', chargerId: s.chargerId });
        stations.set(s.chargerId, { ...s, version: expected + 1 });
        return ok(undefined);
      },
      project: async (chargerId, accruals, events, state, previousSeq) => {
        projected.push({ chargerId, changes: segmentChanges(events), previousSeq, lastSeq: state.lastSeq });
        for (const a of accruals) rows.push({ chargerId, evseId: a.evseId, day: a.day, time: a.time });
        for (const p of state.ports) {
          states.push({
            chargerId,
            evseId: p.evseId,
            state: p.state,
            reported: p.reported,
            since: Instant.toIso(p.since),
          });
        }
      },
    };
    const result = await work(tx);
    if (result.ok) {
      for (const [k, v] of stations) this.stations.set(k, v);
      for (const r of rows) {
        const key = `${r.chargerId}|${r.evseId}|${r.day}`;
        const prev = this.rows.get(key);
        this.rows.set(key, { ...r, time: addTime(prev?.time ?? zeroTime, r.time) });
      }
      for (const s of states) this.states.set(`${s.chargerId}|${s.evseId}`, s);
      for (const { chargerId, changes, previousSeq, lastSeq } of projected) {
        // Another writer moved the aggregate since the segments were last kept: drop the open ones.
        if ((this.marks.get(chargerId) ?? 0) !== previousSeq)
          for (const [k, seg] of this.segments)
            if (seg.chargerId === chargerId && seg.endedSeq === null) this.segments.delete(k);
        for (const c of changes) this.applySegment(chargerId, c);
        this.marks.set(chargerId, lastSeq);
      }
    }
    return result;
  }

  private applySegment(chargerId: string, c: SegmentChange): void {
    if (c.kind === 'Open') {
      this.segments.set(`${chargerId}|${c.segment.evseId}|${c.segment.startedSeq}`, {
        chargerId,
        evseId: c.segment.evseId,
        state: c.segment.state,
        stationWide: c.segment.stationWide,
        previous: c.segment.previous,
        startedAt: Instant.toIso(c.segment.startedAt),
        startedSeq: c.segment.startedSeq,
        endedAt: null,
        endedSeq: null,
        next: null,
      });
      return;
    }
    for (const [k, s] of this.segments)
      if (s.chargerId === chargerId && s.evseId === c.evseId && s.endedSeq === null)
        this.segments.set(k, { ...s, endedAt: Instant.toIso(c.endedAt), endedSeq: c.endedSeq, next: c.next });
  }

  private select(r: DayRange): Row[] {
    return [...this.rows.values()].filter(
      (row) =>
        row.day >= r.fromDay &&
        row.day < r.toDay &&
        (r.chargerId === undefined || row.chargerId === r.chargerId),
    );
  }

  async portTime(r: DayRange): Promise<PortTime> {
    return this.select(r).reduce((acc, row) => addTime(acc, row.time), zeroTime);
  }

  async portTimeByCharger(r: DayRange) {
    const by = new Map<string, PortTime>();
    for (const row of this.select(r))
      by.set(row.chargerId, addTime(by.get(row.chargerId) ?? zeroTime, row.time));
    return [...by].sort(([a], [b]) => byCode(a, b)).map(([chargerId, time]) => ({ chargerId, time }));
  }

  async portTimeByDay(r: DayRange) {
    const by = new Map<string, PortTime>();
    for (const row of this.select(r)) by.set(row.day, addTime(by.get(row.day) ?? zeroTime, row.time));
    return [...by].sort(([a], [b]) => byCode(a, b)).map(([day, time]) => ({ day, time }));
  }

  async portTimeByPort(r: DayRange) {
    const by = new Map<string, { chargerId: string; evseId: number; time: PortTime }>();
    for (const row of this.select(r)) {
      const k = `${row.chargerId}|${row.evseId}`;
      const prev = by.get(k);
      by.set(k, {
        chargerId: row.chargerId,
        evseId: row.evseId,
        time: addTime(prev?.time ?? zeroTime, row.time),
      });
    }
    return [...by.values()].sort((a, b) => byCode(a.chargerId, b.chargerId) || a.evseId - b.evseId);
  }

  async outageSegments(r: InstantRange): Promise<readonly OutageSegmentView[]> {
    const [from, to] = [Date.parse(r.from), Date.parse(r.to)];
    return [...this.segments.values()]
      .filter(
        (s) =>
          (r.chargerId === undefined || s.chargerId === r.chargerId) &&
          Date.parse(s.startedAt) < to &&
          (s.endedAt === null || Date.parse(s.endedAt) > from),
      )
      .sort((a, b) => byCode(a.chargerId, b.chargerId) || a.evseId - b.evseId || a.startedSeq - b.startedSeq);
  }

  async portTimeAndOutages(r: DayRange): Promise<PortTimeAndOutages> {
    return {
      ports: await this.portTimeByPort(r),
      segments: await this.outageSegments({
        from: `${r.fromDay}T00:00:00.000Z`,
        to: `${r.toDay}T00:00:00.000Z`,
        ...(r.chargerId === undefined ? {} : { chargerId: r.chargerId }),
      }),
    };
  }

  async portStates(chargerId?: string): Promise<readonly PortStateView[]> {
    return [...this.states.values()]
      .filter((s) => chargerId === undefined || s.chargerId === chargerId)
      .sort((a, b) => byCode(a.chargerId, b.chargerId) || a.evseId - b.evseId);
  }
}
