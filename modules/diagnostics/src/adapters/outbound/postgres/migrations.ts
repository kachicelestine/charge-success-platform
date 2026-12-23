import { type Migration, outboxTableSql } from '@csp/platform';

export const DIAGNOSTICS_SCHEMA = 'diagnostics';

/** Forward-only and checksummed: never edit an applied migration, add the next one. */
export const DIAGNOSTICS_MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_station_diagnosis',
    sql: `
      CREATE TABLE diagnostics.station_diagnosis (
        charger_id text        PRIMARY KEY,
        version    integer     NOT NULL CHECK (version > 0),
        state      jsonb       NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );`,
  },
  {
    // Read model (CQRS-lite): each failed attempt's latest revision, projected in the same
    // transaction as the aggregate.
    id: '0002_failures_read_model',
    sql: `
      CREATE TABLE diagnostics.failures (
        attempt_id           text        PRIMARY KEY,
        charger_id           text        NOT NULL,
        evse_id              integer     NOT NULL,
        failure_reason       text        NOT NULL,
        started_at           timestamptz NOT NULL,
        decided_at           timestamptz NOT NULL,
        domain               text        NOT NULL
          CHECK (domain IN ('Vehicle', 'Charger', 'Power', 'Service', 'Unknown')),
        unknown_reason       text,
        confidence           text        NOT NULL CHECK (confidence IN ('direct', 'pattern', 'none')),
        mrec_code            text,
        mrec_unmapped_reason text,
        rule                 text        NOT NULL,
        next_action          text        NOT NULL,
        policy_version       text        NOT NULL,
        revision             integer     NOT NULL CHECK (revision > 0),
        evidence             jsonb       NOT NULL,
        CHECK ((domain = 'Unknown') = (unknown_reason IS NOT NULL)),
        CHECK ((mrec_code IS NULL) <> (mrec_unmapped_reason IS NULL)),
        CHECK (jsonb_array_length(evidence) > 0)
      );
      CREATE INDEX failures_started ON diagnostics.failures (started_at);
      CREATE INDEX failures_charger_started ON diagnostics.failures (charger_id, started_at);`,
  },
  { id: '0003_outbox', sql: outboxTableSql(DIAGNOSTICS_SCHEMA) },
];
