import { appendOutbox, type Database, type Sql } from '@csp/platform';
import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type { ConcurrencyConflict } from '../../../application/ports/health-store.ts';
import type {
  PowerReadModel,
  SessionPowerFilter,
  SessionPowerView,
} from '../../../application/ports/power-read-model.ts';
import type { PowerTransaction, PowerUnitOfWork } from '../../../application/ports/power-store.ts';
import type { PowerEvent, StationPower } from '../../../domain/station-power.ts';
import { sessionPowerV1, toSessionPowerView, toSignalEvents } from '../power-contract-mapper.ts';
import { HEALTH_SCHEMA } from './migrations.ts';

type PowerRow = { state: Omit<StationPower, 'version'>; version: number };

type SessionRow = {
  charger_id: string;
  source_seq: number;
  transaction_ref: string;
  evse_id: number | null;
  started_at: string | null;
  ended_at: string;
  supply: SessionPowerView['supply'];
  lowest_offered_w: number | null;
  mean_offered_w: number | null;
  mean_drawn_w: number | null;
  reference_w: number | null;
  chain: number;
  evidence: number[];
  policy_version: string;
};

const fromRow = (r: SessionRow): SessionPowerView => ({
  chargerId: r.charger_id,
  transactionRef: r.transaction_ref,
  evseId: r.evse_id,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  supply: r.supply,
  lowestOfferedW: r.lowest_offered_w,
  meanOfferedW: r.mean_offered_w,
  meanDrawnW: r.mean_drawn_w,
  referenceW: r.reference_w,
  chain: r.chain,
  evidence: r.evidence,
  sourceSeq: r.source_seq,
  policyVersion: r.policy_version,
});

const transaction = (sql: Sql): PowerTransaction => ({
  async loadPower(chargerId) {
    const { rows } = await sql.query<PowerRow>(
      'SELECT state, version FROM health.station_power WHERE charger_id = $1',
      [chargerId],
    );
    const row = rows[0];
    return row ? ({ ...row.state, version: row.version } as StationPower) : null;
  },

  async savePower(state, expectedVersion): Promise<Result<void, ConcurrencyConflict>> {
    const { version: _, ...body } = state;
    const r =
      expectedVersion === 0
        ? await sql.query(
            `INSERT INTO health.station_power (charger_id, version, state) VALUES ($1, 1, $2)
             ON CONFLICT (charger_id) DO NOTHING`,
            [state.chargerId, JSON.stringify(body)],
          )
        : await sql.query(
            `UPDATE health.station_power SET version = version + 1, state = $3, updated_at = now()
             WHERE charger_id = $1 AND version = $2`,
            [state.chargerId, expectedVersion, JSON.stringify(body)],
          );
    return r.rowCount === 1
      ? ok(undefined)
      : err({ kind: 'ConcurrencyConflict', chargerId: state.chargerId });
  },

  async appendToOutbox(chargerId: ChargerId, events: readonly PowerEvent[]) {
    await appendOutbox(
      sql,
      HEALTH_SCHEMA,
      toSignalEvents(chargerId, events).map((m) => ({
        topic: m.topic,
        key: m.key,
        value: JSON.stringify(m.value),
      })),
    );
  },

  async project(chargerId: ChargerId, events: readonly PowerEvent[]) {
    const v = events.map((e) => toSessionPowerView(chargerId, sessionPowerV1(e.session)));
    if (v.length === 0) return;
    // Appended once each: a summary is never revised, so a repeated row is left as it was.
    await sql.query(
      `INSERT INTO health.session_power (charger_id, source_seq, transaction_ref, evse_id, started_at,
         ended_at, supply, lowest_offered_w, mean_offered_w, mean_drawn_w, reference_w, chain, evidence,
         policy_version)
       SELECT * FROM unnest($1::text[], $2::bigint[], $3::text[], $4::int[], $5::timestamptz[],
         $6::timestamptz[], $7::text[], $8::float8[], $9::float8[], $10::float8[], $11::float8[],
         $12::int[], $13::jsonb[], $14::text[])
       ON CONFLICT (charger_id, source_seq) DO NOTHING`,
      [
        v.map((s) => s.chargerId),
        v.map((s) => s.sourceSeq),
        v.map((s) => s.transactionRef),
        v.map((s) => s.evseId),
        v.map((s) => s.startedAt),
        v.map((s) => s.endedAt),
        v.map((s) => s.supply),
        v.map((s) => s.lowestOfferedW),
        v.map((s) => s.meanOfferedW),
        v.map((s) => s.meanDrawnW),
        v.map((s) => s.referenceW),
        v.map((s) => s.chain),
        v.map((s) => JSON.stringify(s.evidence)),
        v.map((s) => s.policyVersion),
      ],
    );
  },
});

/**
 * Postgres unit of work and read model for StationPower (schema `health`). Same semantics as
 * InMemoryPowerStore; the shared contract suite runs against both.
 */
export class PostgresPowerStore implements PowerUnitOfWork, PowerReadModel {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  run<T, E>(work: (tx: PowerTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    return this.db.transaction(
      (sql) => work(transaction(sql)),
      (r) => r.ok,
    );
  }

  async sessionPower(f: SessionPowerFilter): Promise<readonly SessionPowerView[]> {
    const { rows } = await this.db.query<SessionRow>(
      `SELECT * FROM health.session_power
       WHERE ended_at >= $1::timestamptz AND ended_at < $2::timestamptz
         AND ($3::text IS NULL OR charger_id = $3)
       ORDER BY ended_at DESC, charger_id COLLATE "C" DESC, source_seq DESC LIMIT $4`,
      [f.from, f.to, f.chargerId ?? null, Math.min(f.limit, 10_000_000)],
    );
    return rows.map(fromRow);
  }
}
