import { type ChargerId, err, Instant, ok, type Result } from '@csp/shared-kernel';
import type { DayRange, HealthReadModel, PortStateView } from '../../application/ports/health-read-model.ts';
import type {
  ConcurrencyConflict,
  HealthTransaction,
  HealthUnitOfWork,
} from '../../application/ports/health-store.ts';
import type { StationHealth } from '../../domain/station-health.ts';
import { addTime, type PortTime, zeroTime } from '../../domain/uptime.ts';

type Row = { chargerId: string; evseId: number; day: string; time: PortTime };
/** Code-unit order: the same as Postgres COLLATE "C", so both adapters sort identically. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class InMemoryHealthStore implements HealthUnitOfWork, HealthReadModel {
  readonly stations = new Map<ChargerId, StationHealth>();
  readonly rows = new Map<string, Row>();
  readonly states = new Map<string, PortStateView>();

  async run<T, E>(work: (tx: HealthTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const stations = new Map<ChargerId, StationHealth>();
    const rows: Row[] = [];
    const states: PortStateView[] = [];
    const tx: HealthTransaction = {
      loadHealth: async (id) => stations.get(id) ?? this.stations.get(id) ?? null,
      saveHealth: async (s, expected): Promise<Result<void, ConcurrencyConflict>> => {
        const current = stations.get(s.chargerId) ?? this.stations.get(s.chargerId);
        if ((current?.version ?? 0) !== expected)
          return err({ kind: 'ConcurrencyConflict', chargerId: s.chargerId });
        stations.set(s.chargerId, { ...s, version: expected + 1 });
        return ok(undefined);
      },
      project: async (chargerId, accruals, _events, state) => {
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
    }
    return result;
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

  async portStates(chargerId?: string): Promise<readonly PortStateView[]> {
    return [...this.states.values()]
      .filter((s) => chargerId === undefined || s.chargerId === chargerId)
      .sort((a, b) => byCode(a.chargerId, b.chargerId) || a.evseId - b.evseId);
  }
}
