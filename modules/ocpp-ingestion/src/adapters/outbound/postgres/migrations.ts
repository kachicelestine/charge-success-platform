import { type Migration, outboxTableSql } from '@csp/platform';

export const INGESTION_SCHEMA = 'ingestion';

/**
 * Forward-only. Applied migrations are checksummed: never edit one, add the next.
 * `frames` is the evidence store every classification and compliance exclusion points back to.
 */
export const INGESTION_MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_frame_streams',
    sql: `
      CREATE TABLE ingestion.frame_streams (
        charger_id text        PRIMARY KEY,
        version    integer     NOT NULL CHECK (version > 0),
        state      jsonb       NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );`,
  },
  {
    id: '0002_frames',
    sql: `
      CREATE TABLE ingestion.frames (
        charger_id    text        NOT NULL,
        connection_id text        NOT NULL,
        seq           bigint      NOT NULL,
        received_at   timestamptz NOT NULL,
        kind          text        NOT NULL,
        direction     text,
        raw           text,
        detail        jsonb       NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY (charger_id, connection_id, seq, received_at)
      );
      CREATE INDEX frames_charger_time ON ingestion.frames (charger_id, received_at DESC);
      -- A hypertable when TimescaleDB is present (compose, cloud); a plain table otherwise (tests).
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
          CREATE EXTENSION IF NOT EXISTS timescaledb;
          PERFORM create_hypertable('ingestion.frames', by_range('received_at', INTERVAL '1 day'));
        END IF;
      END $$;`,
  },
  { id: '0003_outbox', sql: outboxTableSql(INGESTION_SCHEMA) },
];
