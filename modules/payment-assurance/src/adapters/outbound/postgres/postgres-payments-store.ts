import type { PaymentFindingKindV1, PaymentFindingStatusV1 } from '@csp/event-contracts';
import { appendOutbox, type Database, type Sql } from '@csp/platform';
import { type ChargerId, err, Instant, ok, type Result } from '@csp/shared-kernel';
import type {
  FindingCount,
  FindingFilter,
  FindingsReadModel,
  FindingView,
} from '../../../application/ports/findings-read-model.ts';
import type {
  ConcurrencyConflict,
  PaymentsTransaction,
  PaymentsUnitOfWork,
  QuietStation,
} from '../../../application/ports/payments-store.ts';
import { exactMinor } from '../../../domain/money.ts';
import type { PaymentPolicy } from '../../../domain/policy.ts';
import {
  auditClockOf,
  emptyStationPayments,
  type NumberedEvent,
  nextCheckAt,
  type StationPayments,
} from '../../../domain/station-payments.ts';
import { findingSnapshot, toIntegrationEvents } from '../contract-mapper.ts';
import { PAYMENTS_SCHEMA } from './migrations.ts';

type PaymentsRow = { state: Omit<StationPayments, 'version'>; version: number };

const iso = (t: Instant | null) => (t === null ? null : Instant.toIso(t));

const transaction = (sql: Sql, policy: PaymentPolicy): PaymentsTransaction => ({
  async loadPayments(chargerId) {
    const { rows } = await sql.query<PaymentsRow>(
      'SELECT state, version FROM payments.station_payments WHERE charger_id = $1',
      [chargerId],
    );
    const row = rows[0];
    return row ? { ...emptyStationPayments(chargerId), ...row.state, version: row.version } : null;
  },

  async savePayments(state, expectedVersion): Promise<Result<void, ConcurrencyConflict>> {
    const { version: _, ...body } = state;
    const params = [
      state.chargerId,
      JSON.stringify(body),
      iso(auditClockOf(state)),
      iso(nextCheckAt(state, policy)),
    ];
    const r =
      expectedVersion === 0
        ? await sql.query(
            `INSERT INTO payments.station_payments (charger_id, version, state, clock, next_check_at)
             VALUES ($1, 1, $2, $3, $4) ON CONFLICT (charger_id) DO NOTHING`,
            params,
          )
        : await sql.query(
            `UPDATE payments.station_payments
             SET version = version + 1, state = $2, clock = $3, next_check_at = $4, updated_at = now()
             WHERE charger_id = $1 AND version = $5`,
            [...params, expectedVersion],
          );
    return r.rowCount === 1
      ? ok(undefined)
      : err({ kind: 'ConcurrencyConflict', chargerId: state.chargerId });
  },

  async appendToOutbox(chargerId: ChargerId, events: readonly NumberedEvent[]) {
    await appendOutbox(
      sql,
      PAYMENTS_SCHEMA,
      toIntegrationEvents(chargerId, events).map((m) => ({
        topic: m.topic,
        key: m.key,
        value: JSON.stringify(m.value),
      })),
    );
  },

  async project(chargerId: ChargerId, events: readonly NumberedEvent[]) {
    // The latest revision per finding within the batch; one upsert can't touch a row twice.
    const latest = new Map<string, FindingView>();
    for (const e of events) {
      const view = findingSnapshot(chargerId, e.finding);
      const seen = latest.get(view.findingId);
      if (!seen || seen.revision < view.revision) latest.set(view.findingId, view);
    }
    const v = [...latest.values()];
    if (v.length === 0) return;
    // A row is only ever replaced by a later revision, so a redelivered batch changes nothing.
    await sql.query(
      `INSERT INTO payments.findings (finding_id, charger_id, payment_ref, kind, status, currency,
         placed_at, refund_minor, release_minor, revision, snapshot)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
         $7::timestamptz[], $8::bigint[], $9::bigint[], $10::int[], $11::jsonb[])
       ON CONFLICT (finding_id) DO UPDATE SET
         kind = EXCLUDED.kind, status = EXCLUDED.status, currency = EXCLUDED.currency,
         placed_at = EXCLUDED.placed_at, refund_minor = EXCLUDED.refund_minor,
         release_minor = EXCLUDED.release_minor, revision = EXCLUDED.revision, snapshot = EXCLUDED.snapshot
       WHERE payments.findings.revision < EXCLUDED.revision`,
      [
        v.map((f) => f.findingId),
        v.map((f) => f.chargerId),
        v.map((f) => f.paymentRef),
        v.map((f) => f.kind),
        v.map((f) => f.status),
        v.map((f) => f.currency),
        v.map((f) => f.placedAt),
        v.map((f) => f.recommendation.refundMinor),
        v.map((f) => f.recommendation.releaseMinor),
        v.map((f) => f.revision),
        v.map((f) => JSON.stringify(f)),
      ],
    );
  },
});

/**
 * Postgres unit of work and read model for payment-assurance (schema `payments`). Same semantics as
 * InMemoryPaymentsStore; the shared contract suite runs against both. Quiet stations are found by
 * the database's clock (`updated_at`), never by the domain's.
 */
export class PostgresPaymentsStore implements PaymentsUnitOfWork, FindingsReadModel {
  private readonly db: Database;
  private readonly policy: PaymentPolicy;
  constructor(db: Database, policy: PaymentPolicy) {
    this.db = db;
    this.policy = policy;
  }

  run<T, E>(work: (tx: PaymentsTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    return this.db.transaction(
      (sql) => work(transaction(sql, this.policy)),
      (r) => r.ok,
    );
  }

  async stations(): Promise<readonly ChargerId[]> {
    const { rows } = await this.db.query<{ charger_id: ChargerId }>(
      'SELECT charger_id FROM payments.station_payments ORDER BY charger_id COLLATE "C"',
    );
    return rows.map((r) => r.charger_id);
  }

  async quietStations(quietForMs: number): Promise<readonly QuietStation[]> {
    const { rows } = await this.db.query<{ charger_id: ChargerId; clock: Date }>(
      `SELECT charger_id, clock FROM payments.station_payments
       WHERE next_check_at IS NOT NULL AND clock IS NOT NULL
         AND updated_at <= now() - make_interval(secs => $1::double precision / 1000)
       ORDER BY charger_id COLLATE "C"`,
      [quietForMs],
    );
    return rows.map((r) => ({ chargerId: r.charger_id, clock: new Date(r.clock).getTime() as Instant }));
  }

  async counts(f: Omit<FindingFilter, 'limit' | 'kind' | 'status'>): Promise<readonly FindingCount[]> {
    const { rows } = await this.db.query<{
      kind: PaymentFindingKindV1;
      status: PaymentFindingStatusV1;
      currency: string;
      count: number;
      refund_minor: string;
      release_minor: string;
    }>(
      `SELECT kind, status, currency, count(*)::int AS count,
         sum(refund_minor)::text AS refund_minor, sum(release_minor)::text AS release_minor
       FROM payments.findings
       WHERE placed_at >= $1::timestamptz AND placed_at < $2::timestamptz
         AND ($3::text IS NULL OR charger_id = $3)
       GROUP BY kind, status, currency
       ORDER BY kind COLLATE "C", status COLLATE "C", currency COLLATE "C"`,
      [f.from, f.to, f.chargerId ?? null],
    );
    return rows.map((r) => ({
      kind: r.kind,
      status: r.status,
      currency: r.currency,
      count: r.count,
      refundMinor: exactMinor(r.refund_minor),
      releaseMinor: exactMinor(r.release_minor),
    }));
  }

  async findings(f: FindingFilter): Promise<readonly FindingView[]> {
    const { rows } = await this.db.query<{ snapshot: FindingView }>(
      `SELECT snapshot FROM payments.findings
       WHERE placed_at >= $1::timestamptz AND placed_at < $2::timestamptz
         AND ($3::text IS NULL OR charger_id = $3) AND ($4::text IS NULL OR kind = $4)
         AND ($5::text IS NULL OR status = $5)
       ORDER BY placed_at DESC, finding_id COLLATE "C" DESC LIMIT $6`,
      [f.from, f.to, f.chargerId ?? null, f.kind ?? null, f.status ?? null, f.limit],
    );
    return rows.map((r) => r.snapshot);
  }
}
