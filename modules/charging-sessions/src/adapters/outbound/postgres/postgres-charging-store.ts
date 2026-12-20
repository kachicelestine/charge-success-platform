import { appendOutbox, type Database, type Sql } from '@csp/platform';
import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type {
  AttemptFilter,
  AttemptView,
  ChargingReadModel,
  Range,
} from '../../../application/ports/charging-read-model.ts';
import type {
  ChargingTransaction,
  ChargingUnitOfWork,
  ConcurrencyConflict,
} from '../../../application/ports/charging-store.ts';
import type { OutcomeCounts } from '../../../domain/metrics.ts';
import type { NumberedEvent, StationActivity } from '../../../domain/station-activity.ts';
import { attemptSnapshot, toAttemptView, toIntegrationEvents } from '../contract-mapper.ts';

type ActivityRow = { state: Omit<StationActivity, 'version'>; version: number };

const COUNTS = `
  count(*) FILTER (WHERE first AND status = 'Succeeded') AS "firstSucceeded",
  count(*) FILTER (WHERE first AND status = 'Failed')    AS "firstFailed",
  count(*) FILTER (WHERE status = 'Succeeded')           AS "succeeded",
  count(*) FILTER (WHERE status = 'Failed')              AS "failed",
  count(*) FILTER (WHERE status = 'Open')                AS "open"`;

const WHERE_RANGE = `started_at >= $1::timestamptz AND started_at < $2::timestamptz
  AND ($3::text IS NULL OR charger_id = $3)`;

const toCounts = (r: OutcomeCounts): OutcomeCounts => ({
  firstSucceeded: r.firstSucceeded,
  firstFailed: r.firstFailed,
  succeeded: r.succeeded,
  failed: r.failed,
  open: r.open,
});

type AttemptRow = {
  attempt_id: string;
  charger_id: string;
  evse_id: number;
  connector_id: number;
  started_at: string;
  trigger: string;
  first: boolean;
  status: AttemptView['status'];
  decided_at: string | null;
  failure_reason: string | null;
  energy_wh: number;
  charging_duration_ms: number;
  session_id: string | null;
  policy_version: string;
  evidence: number[];
};

const fromRow = (r: AttemptRow): AttemptView => ({
  attemptId: r.attempt_id,
  chargerId: r.charger_id,
  evseId: r.evse_id,
  connectorId: r.connector_id,
  startedAt: r.started_at,
  trigger: r.trigger,
  first: r.first,
  status: r.status,
  decidedAt: r.decided_at,
  failureReason: r.failure_reason,
  energyWh: r.energy_wh,
  chargingDurationMs: r.charging_duration_ms,
  sessionId: r.session_id,
  policyVersion: r.policy_version,
  evidence: r.evidence,
});

const transaction = (sql: Sql, policyVersion: string): ChargingTransaction => ({
  async loadActivity(chargerId) {
    const { rows } = await sql.query<ActivityRow>(
      'SELECT state, version FROM charging.station_activity WHERE charger_id = $1',
      [chargerId],
    );
    const row = rows[0];
    return row ? ({ ...row.state, version: row.version } as StationActivity) : null;
  },

  async saveActivity(activity, expectedVersion): Promise<Result<void, ConcurrencyConflict>> {
    const { version: _, ...state } = activity;
    const r =
      expectedVersion === 0
        ? await sql.query(
            `INSERT INTO charging.station_activity (charger_id, version, state) VALUES ($1, 1, $2)
             ON CONFLICT (charger_id) DO NOTHING`,
            [activity.chargerId, JSON.stringify(state)],
          )
        : await sql.query(
            `UPDATE charging.station_activity SET version = version + 1, state = $3, updated_at = now()
             WHERE charger_id = $1 AND version = $2`,
            [activity.chargerId, expectedVersion, JSON.stringify(state)],
          );
    return r.rowCount === 1
      ? ok(undefined)
      : err({ kind: 'ConcurrencyConflict', chargerId: activity.chargerId });
  },

  async appendToOutbox(chargerId: ChargerId, events: readonly NumberedEvent[]) {
    await appendOutbox(
      sql,
      'charging',
      toIntegrationEvents(chargerId, events, policyVersion).map((m) => ({
        topic: m.topic,
        key: m.key,
        value: JSON.stringify(m.value),
      })),
    );
  },

  async project(chargerId: ChargerId, events: readonly NumberedEvent[]) {
    // Last write per attempt wins within the batch; one upsert statement cannot touch a row twice.
    const latest = new Map<string, AttemptView>();
    for (const e of events) {
      if (e.type === 'SessionStarted' || e.type === 'SessionEnded') continue;
      const view = toAttemptView(attemptSnapshot(chargerId, e.attempt, policyVersion));
      latest.set(view.attemptId, view);
    }
    const v = [...latest.values()];
    if (v.length === 0) return;
    await sql.query(
      `INSERT INTO charging.attempts (attempt_id, charger_id, evse_id, connector_id, started_at, trigger,
         first, status, decided_at, failure_reason, energy_wh, charging_duration_ms, session_id,
         policy_version, evidence)
       SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::timestamptz[], $6::text[],
         $7::boolean[], $8::text[], $9::timestamptz[], $10::text[], $11::float8[], $12::bigint[],
         $13::text[], $14::text[], $15::jsonb[])
       ON CONFLICT (attempt_id) DO UPDATE SET
         evse_id = EXCLUDED.evse_id, connector_id = EXCLUDED.connector_id, status = EXCLUDED.status,
         decided_at = EXCLUDED.decided_at, failure_reason = EXCLUDED.failure_reason,
         energy_wh = EXCLUDED.energy_wh, charging_duration_ms = EXCLUDED.charging_duration_ms,
         session_id = EXCLUDED.session_id, first = EXCLUDED.first, evidence = EXCLUDED.evidence`,
      [
        v.map((a) => a.attemptId),
        v.map((a) => a.chargerId),
        v.map((a) => a.evseId),
        v.map((a) => a.connectorId),
        v.map((a) => a.startedAt),
        v.map((a) => a.trigger),
        v.map((a) => a.first),
        v.map((a) => a.status),
        v.map((a) => a.decidedAt),
        v.map((a) => a.failureReason),
        v.map((a) => a.energyWh),
        v.map((a) => a.chargingDurationMs),
        v.map((a) => a.sessionId),
        v.map((a) => a.policyVersion),
        v.map((a) => JSON.stringify(a.evidence)),
      ],
    );
  },
});

/**
 * Postgres unit of work and read model for charging-sessions. Same semantics as
 * InMemoryChargingStore; the shared contract suite runs against both.
 */
export class PostgresChargingStore implements ChargingUnitOfWork, ChargingReadModel {
  private readonly db: Database;
  private readonly policyVersion: string;
  constructor(db: Database, policyVersion: string) {
    this.db = db;
    this.policyVersion = policyVersion;
  }

  run<T, E>(work: (tx: ChargingTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    return this.db.transaction(
      (sql) => work(transaction(sql, this.policyVersion)),
      (r) => r.ok,
    );
  }

  async counts(r: Range & { readonly chargerId?: string }): Promise<OutcomeCounts> {
    const { rows } = await this.db.query<OutcomeCounts>(
      `SELECT ${COUNTS} FROM charging.attempts WHERE ${WHERE_RANGE}`,
      [r.from, r.to, r.chargerId ?? null],
    );
    return toCounts(rows[0] as OutcomeCounts);
  }

  async countsByCharger(r: Range) {
    const { rows } = await this.db.query<OutcomeCounts & { chargerId: string }>(
      `SELECT charger_id AS "chargerId", ${COUNTS} FROM charging.attempts WHERE ${WHERE_RANGE}
       GROUP BY charger_id ORDER BY charger_id COLLATE "C"`,
      [r.from, r.to, null],
    );
    return rows.map((row) => ({ chargerId: row.chargerId, counts: toCounts(row) }));
  }

  async countsByDay(r: Range & { readonly chargerId?: string }) {
    const { rows } = await this.db.query<OutcomeCounts & { day: string }>(
      `SELECT to_char(started_at, 'YYYY-MM-DD') AS day, ${COUNTS} FROM charging.attempts
       WHERE ${WHERE_RANGE} GROUP BY 1 ORDER BY 1`,
      [r.from, r.to, r.chargerId ?? null],
    );
    return rows.map((row) => ({ day: row.day, counts: toCounts(row) }));
  }

  async attempts(f: AttemptFilter): Promise<readonly AttemptView[]> {
    const { rows } = await this.db.query<AttemptRow>(
      `SELECT * FROM charging.attempts WHERE ${WHERE_RANGE} AND ($4::text IS NULL OR status = $4)
       ORDER BY started_at DESC, attempt_id COLLATE "C" DESC LIMIT $5`,
      [f.from, f.to, f.chargerId ?? null, f.status ?? null, f.limit],
    );
    return rows.map(fromRow);
  }

  async failureReasons(r: Range & { readonly chargerId?: string; readonly firstOnly?: boolean }) {
    const { rows } = await this.db.query<{ reason: string; count: number }>(
      `SELECT coalesce(failure_reason, 'Unknown') AS reason, count(*) AS count FROM charging.attempts
       WHERE ${WHERE_RANGE} AND status = 'Failed' AND (NOT $4::boolean OR first)
       GROUP BY 1 ORDER BY count(*) DESC, coalesce(failure_reason, 'Unknown') COLLATE "C"`,
      [r.from, r.to, r.chargerId ?? null, r.firstOnly ?? false],
    );
    return rows;
  }
}
