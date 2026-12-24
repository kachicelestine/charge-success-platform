import { type Migration, outboxTableSql } from '@csp/platform';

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
  {
    // Power signals (docs/specs/power-signals.md): the StationPower aggregate, and one read-model
    // row per session summary, appended once each (the aggregate's seq high-water mark guarantees
    // it; a redelivered batch changes nothing).
    id: '0004_station_power',
    sql: `
      CREATE TABLE health.station_power (
        charger_id text        PRIMARY KEY,
        version    integer     NOT NULL CHECK (version > 0),
        state      jsonb       NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE health.session_power (
        charger_id       text        NOT NULL,
        source_seq       bigint      NOT NULL,
        transaction_ref  text        NOT NULL,
        evse_id          integer,
        started_at       timestamptz,
        ended_at         timestamptz NOT NULL,
        supply           text        NOT NULL,
        lowest_offered_w double precision,
        mean_offered_w   double precision,
        mean_drawn_w     double precision,
        reference_w      double precision,
        chain            integer     NOT NULL CHECK (chain >= 0),
        evidence         jsonb       NOT NULL CHECK (jsonb_array_length(evidence) > 0),
        policy_version   text        NOT NULL,
        PRIMARY KEY (charger_id, source_seq)
      );
      CREATE INDEX session_power_ended ON health.session_power (ended_at);`,
  },
  { id: '0005_outbox', sql: outboxTableSql(HEALTH_SCHEMA) },
  {
    // ADR 0023. A row is written once when a port enters Down or Offline and updated once when it
    // leaves; at most one row per port is open (ended_seq null). outage_segment_marks holds, per
    // charger, the last seq the segments reflect, so the writer can tell when another writer (an
    // older version without segments) moved the aggregate in between.
    id: '0006_outage_segments',
    sql: `
      CREATE TABLE health.outage_segments (
        charger_id   text        NOT NULL,
        evse_id      integer     NOT NULL,
        started_seq  bigint      NOT NULL,
        started_at   timestamptz NOT NULL,
        state        text        NOT NULL CHECK (state IN ('Down', 'Offline')),
        station_wide boolean     NOT NULL,
        prev_state   text        NOT NULL CHECK (prev_state IN ('Up', 'Down', 'Offline', 'Unknown')),
        ended_seq    bigint,
        ended_at     timestamptz,
        next_state   text        CHECK (next_state IN ('Up', 'Down', 'Offline', 'Unknown')),
        PRIMARY KEY (charger_id, evse_id, started_seq),
        CHECK ((ended_seq IS NULL) = (ended_at IS NULL) AND (ended_seq IS NULL) = (next_state IS NULL)),
        CHECK (ended_at IS NULL OR ended_at >= started_at)
      );
      CREATE UNIQUE INDEX outage_segments_one_open ON health.outage_segments (charger_id, evse_id)
        WHERE ended_seq IS NULL;
      CREATE INDEX outage_segments_started ON health.outage_segments (started_at);
      CREATE TABLE health.outage_segment_marks (
        charger_id text   PRIMARY KEY,
        last_seq   bigint NOT NULL
      );`,
  },
];
