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
  {
    // Status time from open data (docs/specs/status-time.md). feed_timeline is the aggregate;
    // the segment tables hold closed segments only, appended once each (the aggregate's seq
    // high-water mark guarantees that). Open segments live in the aggregate's state.
    id: '0003_status_time',
    sql: `
      CREATE TABLE health.feed_timeline (
        feed_id    text        PRIMARY KEY,
        version    integer     NOT NULL CHECK (version > 0),
        state      jsonb       NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE health.status_segment (
        feed_id      text             NOT NULL,
        evse_key     text             NOT NULL,
        from_at      timestamptz      NOT NULL,
        to_at        timestamptz      NOT NULL,
        status       jsonb            NOT NULL,
        description  jsonb,
        CHECK (to_at > from_at),
        PRIMARY KEY (feed_id, evse_key, from_at)
      );
      CREATE INDEX status_segment_window ON health.status_segment (feed_id, from_at, to_at);
      CREATE TABLE health.coverage_segment (
        feed_id text        NOT NULL,
        from_at timestamptz NOT NULL,
        to_at   timestamptz NOT NULL,
        CHECK (to_at > from_at),
        PRIMARY KEY (feed_id, from_at)
      );`,
  },
];
