import type { Database, Sql } from '@csp/platform';
import { type ChargerId, err, Instant, ok, type Result } from '@csp/shared-kernel';
import type {
  DayRange,
  HealthReadModel,
  PortStateView,
} from '../../../application/ports/health-read-model.ts';
import type {
  ConcurrencyConflict,
  HealthTransaction,
  HealthUnitOfWork,
} from '../../../application/ports/health-store.ts';
import type { Accrual, StationHealth } from '../../../domain/station-health.ts';
import { addTime, type PortTime } from '../../../domain/uptime.ts';

type HealthRow = { state: Omit<StationHealth, 'version'>; version: number };

const SUMS = `
  coalesce(sum(up_ms), 0)       AS "upMs",
  coalesce(sum(down_ms), 0)     AS "downMs",
  coalesce(sum(offline_ms), 0)  AS "offlineMs",
  coalesce(sum(unknown_ms), 0)  AS "unknownMs",
  coalesce(sum(excluded_ms), 0) AS "excludedMs"`;
const WHERE_DAYS = `day >= $1::date AND day < $2::date AND ($3::text IS NULL OR charger_id = $3)`;

const toTime = (r: PortTime): PortTime => ({
  upMs: r.upMs,
  downMs: r.downMs,
  offlineMs: r.offlineMs,
  unknownMs: r.unknownMs,
  excludedMs: r.excludedMs,
});

const transaction = (sql: Sql): HealthTransaction => ({
  async loadHealth(chargerId) {
    const { rows } = await sql.query<HealthRow>(
      'SELECT state, version FROM health.station_health WHERE charger_id = $1',
      [chargerId],
    );
    const row = rows[0];
    return row ? ({ ...row.state, version: row.version } as StationHealth) : null;
  },

  async saveHealth(health, expectedVersion): Promise<Result<void, ConcurrencyConflict>> {
    const { version: _, ...state } = health;
    const r =
      expectedVersion === 0
        ? await sql.query(
            `INSERT INTO health.station_health (charger_id, version, state) VALUES ($1, 1, $2)
             ON CONFLICT (charger_id) DO NOTHING`,
            [health.chargerId, JSON.stringify(state)],
          )
        : await sql.query(
            `UPDATE health.station_health SET version = version + 1, state = $3, updated_at = now()
             WHERE charger_id = $1 AND version = $2`,
            [health.chargerId, expectedVersion, JSON.stringify(state)],
          );
    return r.rowCount === 1
      ? ok(undefined)
      : err({ kind: 'ConcurrencyConflict', chargerId: health.chargerId });
  },

  async project(chargerId: ChargerId, accruals: readonly Accrual[], _events, state) {
    // Pre-aggregate per (port, day): one upsert statement cannot touch the same row twice.
    const merged = new Map<string, Accrual>();
    for (const a of accruals) {
      const k = `${a.evseId}|${a.day}`;
      const prev = merged.get(k);
      merged.set(k, prev ? { ...a, time: addTime(prev.time, a.time) } : a);
    }
    const rows = [...merged.values()];
    if (rows.length > 0) {
      await sql.query(
        `INSERT INTO health.port_daily (charger_id, evse_id, day, up_ms, down_ms, offline_ms, unknown_ms, excluded_ms)
         SELECT $1, * FROM unnest($2::int[], $3::date[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[], $8::bigint[])
         ON CONFLICT (charger_id, evse_id, day) DO UPDATE SET
           up_ms       = health.port_daily.up_ms       + EXCLUDED.up_ms,
           down_ms     = health.port_daily.down_ms     + EXCLUDED.down_ms,
           offline_ms  = health.port_daily.offline_ms  + EXCLUDED.offline_ms,
           unknown_ms  = health.port_daily.unknown_ms  + EXCLUDED.unknown_ms,
           excluded_ms = health.port_daily.excluded_ms + EXCLUDED.excluded_ms`,
        [
          chargerId,
          rows.map((a) => a.evseId),
          rows.map((a) => a.day),
          rows.map((a) => Math.round(a.time.upMs)),
          rows.map((a) => Math.round(a.time.downMs)),
          rows.map((a) => Math.round(a.time.offlineMs)),
          rows.map((a) => Math.round(a.time.unknownMs)),
          rows.map((a) => Math.round(a.time.excludedMs)),
        ],
      );
    }
    if (state.ports.length > 0) {
      await sql.query(
        `INSERT INTO health.port_state (charger_id, evse_id, state, reported, since)
         SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[], $5::timestamptz[])
         ON CONFLICT (charger_id, evse_id) DO UPDATE SET
           state = EXCLUDED.state, reported = EXCLUDED.reported, since = EXCLUDED.since`,
        [
          chargerId,
          state.ports.map((p) => p.evseId),
          state.ports.map((p) => p.state),
          state.ports.map((p) => p.reported),
          state.ports.map((p) => Instant.toIso(p.since)),
        ],
      );
    }
  },
});

/** Postgres unit of work and read model for charger-health; same semantics as InMemoryHealthStore. */
export class PostgresHealthStore implements HealthUnitOfWork, HealthReadModel {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  run<T, E>(work: (tx: HealthTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    return this.db.transaction(
      (sql) => work(transaction(sql)),
      (r) => r.ok,
    );
  }

  async portTime(r: DayRange): Promise<PortTime> {
    const { rows } = await this.db.query<PortTime>(
      `SELECT ${SUMS} FROM health.port_daily WHERE ${WHERE_DAYS}`,
      [r.fromDay, r.toDay, r.chargerId ?? null],
    );
    return toTime(rows[0] as PortTime);
  }

  async portTimeByCharger(r: DayRange) {
    const { rows } = await this.db.query<PortTime & { chargerId: string }>(
      `SELECT charger_id AS "chargerId", ${SUMS} FROM health.port_daily WHERE ${WHERE_DAYS}
       GROUP BY charger_id ORDER BY charger_id COLLATE "C"`,
      [r.fromDay, r.toDay, r.chargerId ?? null],
    );
    return rows.map((row) => ({ chargerId: row.chargerId, time: toTime(row) }));
  }

  async portTimeByDay(r: DayRange) {
    const { rows } = await this.db.query<PortTime & { day: string }>(
      `SELECT day, ${SUMS} FROM health.port_daily WHERE ${WHERE_DAYS} GROUP BY day ORDER BY day`,
      [r.fromDay, r.toDay, r.chargerId ?? null],
    );
    return rows.map((row) => ({ day: row.day, time: toTime(row) }));
  }

  async portStates(chargerId?: string): Promise<readonly PortStateView[]> {
    const { rows } = await this.db.query<PortStateView>(
      `SELECT charger_id AS "chargerId", evse_id AS "evseId", state, reported, since
       FROM health.port_state WHERE ($1::text IS NULL OR charger_id = $1)
       ORDER BY charger_id COLLATE "C", evse_id`,
      [chargerId ?? null],
    );
    return rows;
  }
}
