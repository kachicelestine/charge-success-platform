import type { Migration } from '@csp/platform';

export const HEALTH_SCHEMA = 'health';

/** Forward-only and checksummed: never edit an applied migration, add the next one. */
export const HEALTH_MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_station_health',
    sql: `
      CREATE TABLE health.station_health (
        charger_id text        PRIMARY KEY,
        version    integer     NOT NULL CHECK (version > 0),
        state      jsonb       NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );`,
  },
  {
    // Read models. port_daily is additive: each accrual adds time, so replays must never reach it
    // twice (the aggregate's sequence high-water mark guarantees that).
    id: '0002_port_read_models',
    sql: `
      CREATE TABLE health.port_daily (
        charger_id  text    NOT NULL,
        evse_id     integer NOT NULL,
        day         date    NOT NULL,
        up_ms       bigint  NOT NULL DEFAULT 0,
        down_ms     bigint  NOT NULL DEFAULT 0,
        offline_ms  bigint  NOT NULL DEFAULT 0,
        unknown_ms  bigint  NOT NULL DEFAULT 0,
        excluded_ms bigint  NOT NULL DEFAULT 0,
        PRIMARY KEY (charger_id, evse_id, day)
      );
      CREATE INDEX port_daily_day ON health.port_daily (day);
      CREATE TABLE health.port_state (
        charger_id text        NOT NULL,
        evse_id    integer     NOT NULL,
        state      text        NOT NULL CHECK (state IN ('Up', 'Down', 'Offline', 'Unknown')),
        reported   text,
        since      timestamptz NOT NULL,
        PRIMARY KEY (charger_id, evse_id)
      );`,
  },
];
