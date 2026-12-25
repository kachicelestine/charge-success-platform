import { type Migration, outboxTableSql } from '@csp/platform';

export const PAYMENTS_SCHEMA = 'payments';

/** Forward-only and checksummed: never edit an applied migration, add the next one. */
export const PAYMENTS_MIGRATIONS: readonly Migration[] = [
  {
    // The aggregate as JSON with an optimistic version (ADR 0009). `clock` and `next_check_at`
    // are copies of what the state says, kept as columns so the tick can find quiet stations
    // without loading every row (spec §8).
    id: '0001_station_payments',
    sql: `
      CREATE TABLE payments.station_payments (
        charger_id    text        PRIMARY KEY,
        version       integer     NOT NULL CHECK (version > 0),
        state         jsonb       NOT NULL,
        clock         timestamptz,
        next_check_at timestamptz,
        updated_at    timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX station_payments_due ON payments.station_payments (updated_at)
        WHERE next_check_at IS NOT NULL;`,
  },
  {
    // Read model (CQRS-lite): each hold's latest finding, projected in the same transaction as the
    // aggregate. Money in minor units; the snapshot is the published one.
    id: '0002_findings_read_model',
    sql: `
      CREATE TABLE payments.findings (
        finding_id     text        PRIMARY KEY,
        charger_id     text        NOT NULL,
        payment_ref    text        NOT NULL,
        kind           text        NOT NULL,
        status         text        NOT NULL CHECK (status IN ('Open', 'Resolved', 'Withdrawn')),
        currency       text        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        placed_at      timestamptz NOT NULL,
        refund_minor   bigint      NOT NULL CHECK (refund_minor >= 0),
        release_minor  bigint      NOT NULL CHECK (release_minor >= 0),
        revision       integer     NOT NULL CHECK (revision > 0),
        snapshot       jsonb       NOT NULL,
        CHECK ((status = 'Open') = (refund_minor + release_minor > 0)),
        CHECK (jsonb_array_length(snapshot->'evidence'->'paymentEventIds') > 0)
      );
      CREATE INDEX findings_placed ON payments.findings (placed_at);
      CREATE INDEX findings_charger_placed ON payments.findings (charger_id, placed_at);`,
  },
  { id: '0003_outbox', sql: outboxTableSql(PAYMENTS_SCHEMA) },
];
