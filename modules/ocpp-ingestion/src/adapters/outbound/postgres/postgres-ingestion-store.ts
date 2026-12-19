import type { Topic } from '@csp/event-contracts';
import { appendOutbox, type Database, type Sql } from '@csp/platform';
import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type {
  ConcurrencyConflict,
  EvidenceFrame,
  IngestionTransaction,
  IngestionUnitOfWork,
} from '../../../application/ports/ingestion-store.ts';
import type { FrameStream } from '../../../domain/frame-stream.ts';
import type { ChargerEvent } from '../../../domain/model.ts';
import { toChargerEventV1 } from '../charger-event-mapper.ts';

const TOPIC = 'charger-events.v1' satisfies Topic;

/** The aggregate is stored whole as a JSON document; its version lives in its own column. */
type StreamRow = { state: Omit<FrameStream, 'version'>; version: number };

const transaction = (sql: Sql): IngestionTransaction => ({
  async loadStream(chargerId) {
    const { rows } = await sql.query<StreamRow>(
      'SELECT state, version FROM ingestion.frame_streams WHERE charger_id = $1',
      [chargerId],
    );
    const row = rows[0];
    return row ? ({ ...row.state, version: row.version } as FrameStream) : null;
  },

  async saveStream(stream, expectedVersion): Promise<Result<void, ConcurrencyConflict>> {
    const { version: _, ...state } = stream;
    const r =
      expectedVersion === 0
        ? await sql.query(
            `INSERT INTO ingestion.frame_streams (charger_id, version, state) VALUES ($1, 1, $2)
             ON CONFLICT (charger_id) DO NOTHING`,
            [stream.chargerId, JSON.stringify(state)],
          )
        : await sql.query(
            `UPDATE ingestion.frame_streams SET version = version + 1, state = $3, updated_at = now()
             WHERE charger_id = $1 AND version = $2`,
            [stream.chargerId, expectedVersion, JSON.stringify(state)],
          );
    return r.rowCount === 1
      ? ok(undefined)
      : err({ kind: 'ConcurrencyConflict', chargerId: stream.chargerId });
  },

  async storeEvidence(chargerId: ChargerId, frames: readonly EvidenceFrame[]) {
    if (frames.length === 0) return;
    const details = frames.map(({ record }) => {
      const { connectionId: _c, seq: _s, receivedAt: _r, kind: _k, ...rest } = record;
      if (record.kind === 'Frame') return { direction: record.direction, frameType: record.frame.type };
      return rest;
    });
    await sql.query(
      `INSERT INTO ingestion.frames (charger_id, connection_id, seq, received_at, kind, direction, raw, detail)
       SELECT $1, * FROM unnest($2::text[], $3::bigint[], $4::timestamptz[], $5::text[], $6::text[], $7::text[], $8::jsonb[])
       ON CONFLICT DO NOTHING`,
      [
        chargerId,
        frames.map((f) => f.record.connectionId),
        frames.map((f) => f.record.seq),
        frames.map((f) => new Date(f.record.receivedAt).toISOString()),
        frames.map((f) => f.record.kind),
        frames.map((f) => (f.record.kind === 'Frame' ? f.record.direction : null)),
        frames.map((f) => f.raw),
        details.map((d) => JSON.stringify(d)),
      ],
    );
  },

  async appendToOutbox(events: readonly ChargerEvent[]) {
    await appendOutbox(
      sql,
      'ingestion',
      events.map((e) => ({ topic: TOPIC, key: e.chargerId, value: JSON.stringify(toChargerEventV1(e)) })),
    );
  },
});

/**
 * Postgres unit of work for the ingestion context: aggregate, evidence and outbox commit in one
 * transaction (commit on Ok, roll back on Err or throw). Semantics match InMemoryIngestionStore;
 * the shared contract suite runs against both.
 */
export class PostgresIngestionStore implements IngestionUnitOfWork {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  run<T, E>(work: (tx: IngestionTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    return this.db.transaction(
      (sql) => work(transaction(sql)),
      (r) => r.ok,
    );
  }
}
