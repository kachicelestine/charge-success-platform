import { type Migration, outboxTableSql } from '@csp/platform';

export const CHARGING_SCHEMA = 'charging';

/** Forward-only and checksummed: never edit an applied migration, add the next one. */
export const CHARGING_MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_station_activity',
    sql: `
      CREATE TABLE charging.station_activity (
        charger_id text        PRIMARY KEY,
        version    integer     NOT NULL CHECK (version > 0),
        state      jsonb       NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );`,
  },
  {
    // Read model (CQRS-lite): projected in the same transaction as the aggregate.
    id: '0002_attempts_read_model',
    sql: `
      CREATE TABLE charging.attempts (
        attempt_id           text             PRIMARY KEY,
        charger_id           text             NOT NULL,
        evse_id              integer          NOT NULL,
        connector_id         integer          NOT NULL,
        started_at           timestamptz      NOT NULL,
        trigger              text             NOT NULL,
        first                boolean          NOT NULL,
        status               text             NOT NULL CHECK (status IN ('Open', 'Succeeded', 'Failed')),
        decided_at           timestamptz,
        failure_reason       text,
        energy_wh            double precision NOT NULL,
        charging_duration_ms bigint           NOT NULL,
        session_id           text,
        policy_version       text             NOT NULL,
        evidence             jsonb            NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE INDEX attempts_started ON charging.attempts (started_at);
      CREATE INDEX attempts_charger_started ON charging.attempts (charger_id, started_at);`,
  },
  { id: '0003_outbox', sql: outboxTableSql(CHARGING_SCHEMA) },
];
