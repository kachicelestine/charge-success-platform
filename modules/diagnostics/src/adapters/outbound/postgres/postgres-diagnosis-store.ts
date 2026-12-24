import { appendOutbox, type Database, type Sql } from '@csp/platform';
import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type {
  DiagnosisReadModel,
  FailureCount,
  FailureFilter,
  FailureView,
} from '../../../application/ports/diagnosis-read-model.ts';
import type {
  ConcurrencyConflict,
  DiagnosisTransaction,
  DiagnosisUnitOfWork,
} from '../../../application/ports/diagnosis-store.ts';
import {
  emptyStationDiagnosis,
  type FailureCase,
  type NumberedEvent,
  type StationDiagnosis,
} from '../../../domain/station-diagnosis.ts';
import { failureSnapshot, toFailureView, toIntegrationEvents } from '../contract-mapper.ts';
import { DIAGNOSTICS_SCHEMA } from './migrations.ts';

/** The aggregate as stored. A row saved before diagnostics read `signals.v1` lacks the supply fields. */
type StoredState = Omit<StationDiagnosis, 'version' | 'lastSupplySeq' | 'supplies' | 'cases'> &
  Partial<Pick<StationDiagnosis, 'lastSupplySeq' | 'supplies'>> & {
    readonly cases: readonly (Omit<FailureCase, 'awaitingSupply'> & {
      readonly awaitingSupply?: readonly number[];
    })[];
  };
type DiagnosisRow = { state: StoredState; version: number };

/** Such a row has applied no signal, holds no verdict, and none of its cases waits for one. */
const restore = (state: StoredState, version: number): StationDiagnosis => ({
  ...emptyStationDiagnosis(state.chargerId),
  ...state,
  cases: state.cases.map((c) => ({ ...c, awaitingSupply: c.awaitingSupply ?? [] })),
  version,
});

type FailureRow = {
  attempt_id: string;
  charger_id: string;
  evse_id: number;
  failure_reason: string;
  started_at: string;
  decided_at: string;
  domain: FailureView['domain'];
  unknown_reason: string | null;
  confidence: FailureView['confidence'];
  mrec_code: string | null;
  mrec_unmapped_reason: string | null;
  rule: string;
  next_action: string;
  policy_version: string;
  revision: number;
  evidence: number[];
};

const fromRow = (r: FailureRow): FailureView => ({
  attemptId: r.attempt_id,
  chargerId: r.charger_id,
  evseId: r.evse_id,
  failureReason: r.failure_reason,
  startedAt: r.started_at,
  decidedAt: r.decided_at,
  domain: r.domain,
  unknownReason: r.unknown_reason,
  confidence: r.confidence,
  mrecCode: r.mrec_code,
  mrecUnmappedReason: r.mrec_unmapped_reason,
  rule: r.rule,
  nextAction: r.next_action,
  policyVersion: r.policy_version,
  revision: r.revision,
  evidence: r.evidence,
});

const transaction = (sql: Sql): DiagnosisTransaction => ({
  async loadDiagnosis(chargerId) {
    const { rows } = await sql.query<DiagnosisRow>(
      'SELECT state, version FROM diagnostics.station_diagnosis WHERE charger_id = $1',
      [chargerId],
    );
    const row = rows[0];
    return row ? restore(row.state, row.version) : null;
  },

  async saveDiagnosis(state, expectedVersion): Promise<Result<void, ConcurrencyConflict>> {
    const { version: _, ...body } = state;
    const r =
      expectedVersion === 0
        ? await sql.query(
            `INSERT INTO diagnostics.station_diagnosis (charger_id, version, state) VALUES ($1, 1, $2)
             ON CONFLICT (charger_id) DO NOTHING`,
            [state.chargerId, JSON.stringify(body)],
          )
        : await sql.query(
            `UPDATE diagnostics.station_diagnosis SET version = version + 1, state = $3, updated_at = now()
             WHERE charger_id = $1 AND version = $2`,
            [state.chargerId, expectedVersion, JSON.stringify(body)],
          );
    return r.rowCount === 1
      ? ok(undefined)
      : err({ kind: 'ConcurrencyConflict', chargerId: state.chargerId });
  },

  async appendToOutbox(chargerId: ChargerId, events: readonly NumberedEvent[]) {
    await appendOutbox(
      sql,
      DIAGNOSTICS_SCHEMA,
      toIntegrationEvents(chargerId, events).map((m) => ({
        topic: m.topic,
        key: m.key,
        value: JSON.stringify(m.value),
      })),
    );
  },

  async project(chargerId: ChargerId, events: readonly NumberedEvent[]) {
    // The latest revision per attempt within the batch; one upsert can't touch a row twice.
    const latest = new Map<string, FailureView>();
    for (const e of events) {
      const view = toFailureView(failureSnapshot(chargerId, e.failure));
      const seen = latest.get(view.attemptId);
      if (!seen || seen.revision < view.revision) latest.set(view.attemptId, view);
    }
    const v = [...latest.values()];
    if (v.length === 0) return;
    // A row is only ever replaced by a later revision, so a redelivered batch changes nothing.
    await sql.query(
      `INSERT INTO diagnostics.failures (attempt_id, charger_id, evse_id, failure_reason, started_at,
         decided_at, domain, unknown_reason, confidence, mrec_code, mrec_unmapped_reason, rule,
         next_action, policy_version, revision, evidence)
       SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::timestamptz[],
         $6::timestamptz[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[],
         $13::text[], $14::text[], $15::int[], $16::jsonb[])
       ON CONFLICT (attempt_id) DO UPDATE SET
         domain = EXCLUDED.domain, unknown_reason = EXCLUDED.unknown_reason,
         confidence = EXCLUDED.confidence, mrec_code = EXCLUDED.mrec_code,
         mrec_unmapped_reason = EXCLUDED.mrec_unmapped_reason, rule = EXCLUDED.rule,
         next_action = EXCLUDED.next_action, policy_version = EXCLUDED.policy_version,
         revision = EXCLUDED.revision, evidence = EXCLUDED.evidence
       WHERE diagnostics.failures.revision < EXCLUDED.revision`,
      [
        v.map((f) => f.attemptId),
        v.map((f) => f.chargerId),
        v.map((f) => f.evseId),
        v.map((f) => f.failureReason),
        v.map((f) => f.startedAt),
        v.map((f) => f.decidedAt),
        v.map((f) => f.domain),
        v.map((f) => f.unknownReason),
        v.map((f) => f.confidence),
        v.map((f) => f.mrecCode),
        v.map((f) => f.mrecUnmappedReason),
        v.map((f) => f.rule),
        v.map((f) => f.nextAction),
        v.map((f) => f.policyVersion),
        v.map((f) => f.revision),
        v.map((f) => JSON.stringify(f.evidence)),
      ],
    );
  },
});

/**
 * Postgres unit of work and read model for diagnostics (schema `diagnostics`). Same semantics as
 * InMemoryDiagnosisStore; the shared contract suite runs against both.
 */
export class PostgresDiagnosisStore implements DiagnosisUnitOfWork, DiagnosisReadModel {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  run<T, E>(work: (tx: DiagnosisTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    return this.db.transaction(
      (sql) => work(transaction(sql)),
      (r) => r.ok,
    );
  }

  async stations(): Promise<readonly ChargerId[]> {
    const { rows } = await this.db.query<{ charger_id: ChargerId }>(
      'SELECT charger_id FROM diagnostics.station_diagnosis ORDER BY charger_id COLLATE "C"',
    );
    return rows.map((r) => r.charger_id);
  }

  async counts(f: Omit<FailureFilter, 'limit' | 'domain'>): Promise<readonly FailureCount[]> {
    const { rows } = await this.db.query<FailureCount>(
      `SELECT domain, rule, count(*) AS count FROM diagnostics.failures
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND ($3::text IS NULL OR charger_id = $3)
       GROUP BY domain, rule ORDER BY domain COLLATE "C", rule COLLATE "C"`,
      [f.from, f.to, f.chargerId ?? null],
    );
    return rows;
  }

  async failures(f: FailureFilter): Promise<readonly FailureView[]> {
    const { rows } = await this.db.query<FailureRow>(
      `SELECT * FROM diagnostics.failures
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND ($3::text IS NULL OR charger_id = $3) AND ($4::text IS NULL OR domain = $4)
       ORDER BY started_at DESC, attempt_id COLLATE "C" DESC LIMIT $5`,
      [f.from, f.to, f.chargerId ?? null, f.domain ?? null, f.limit],
    );
    return rows.map(fromRow);
  }
}
