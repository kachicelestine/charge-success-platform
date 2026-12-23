import type { Database, Sql } from '@csp/platform';
import { err, Instant, ok, type Result } from '@csp/shared-kernel';
import type {
  StatusTimeReadModel,
  StatusTimeTransaction,
  StatusTimeUnitOfWork,
  StoredTimeline,
  TimelineConflict,
} from '../../../application/ports/status-time-store.ts';
import type { CoverageSegment, FeedTimeline, StatusSegment } from '../../../domain/feed-timeline.ts';
import type { EvseDescription, PublishedStatus } from '../../../domain/published-status.ts';
import type { TimeWindow } from '../../../domain/status-time.ts';

type TimelineRow = { state: Omit<FeedTimeline, 'version'>; version: number };
type SegmentRow = {
  evseKey: string;
  fromAt: string;
  toAt: string;
  status: PublishedStatus;
  description: EvseDescription | null;
};
type CoverageRow = { fromAt: string; toAt: string };

const instant = (iso: string): Instant => Date.parse(iso) as Instant;
const iso = (t: Instant): string => Instant.toIso(t);

const transaction = (sql: Sql): StatusTimeTransaction => ({
  async loadTimeline(feedId) {
    const { rows } = await sql.query<TimelineRow>(
      'SELECT state, version FROM health.feed_timeline WHERE feed_id = $1',
      [feedId],
    );
    const row = rows[0];
    return row ? ({ ...row.state, version: row.version } as FeedTimeline) : null;
  },

  async saveTimeline(timeline, expectedVersion): Promise<Result<void, TimelineConflict>> {
    const { version: _, ...state } = timeline;
    const r =
      expectedVersion === 0
        ? await sql.query(
            `INSERT INTO health.feed_timeline (feed_id, version, state) VALUES ($1, 1, $2)
             ON CONFLICT (feed_id) DO NOTHING`,
            [timeline.feedId, JSON.stringify(state)],
          )
        : await sql.query(
            `UPDATE health.feed_timeline SET version = version + 1, state = $3, updated_at = now()
             WHERE feed_id = $1 AND version = $2`,
            [timeline.feedId, expectedVersion, JSON.stringify(state)],
          );
    return r.rowCount === 1 ? ok(undefined) : err({ kind: 'ConcurrencyConflict', feedId: timeline.feedId });
  },

  async project(feedId, segments, coverage) {
    if (segments.length > 0)
      await sql.query(
        `INSERT INTO health.status_segment (feed_id, evse_key, from_at, to_at, status, description)
         SELECT $1, * FROM unnest($2::text[], $3::timestamptz[], $4::timestamptz[], $5::jsonb[], $6::jsonb[])`,
        [
          feedId,
          segments.map((s) => s.evseKey),
          segments.map((s) => iso(s.from)),
          segments.map((s) => iso(s.to)),
          segments.map((s) => JSON.stringify(s.status)),
          segments.map((s) => (s.description === null ? null : JSON.stringify(s.description))),
        ],
      );
    if (coverage.length > 0)
      await sql.query(
        `INSERT INTO health.coverage_segment (feed_id, from_at, to_at)
         SELECT $1, * FROM unnest($2::timestamptz[], $3::timestamptz[])`,
        [feedId, coverage.map((c) => iso(c.from)), coverage.map((c) => iso(c.to))],
      );
  },
});

/** Postgres unit of work and read model for status time; same semantics as InMemoryStatusTimeStore. */
export class PostgresStatusTimeStore implements StatusTimeUnitOfWork, StatusTimeReadModel {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  run<T, E>(work: (tx: StatusTimeTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    return this.db.transaction(
      (sql) => work(transaction(sql)),
      (r) => r.ok,
    );
  }

  async feeds(): Promise<readonly string[]> {
    const { rows } = await this.db.query<{ feedId: string }>(
      'SELECT feed_id AS "feedId" FROM health.feed_timeline ORDER BY feed_id COLLATE "C"',
    );
    return rows.map((r) => r.feedId);
  }

  /**
   * The timeline and its closed segments are read from one snapshot (REPEATABLE READ). Under READ
   * COMMITTED a writer committing between the reads could add a closed segment that the older
   * timeline still holds open, and the query would count that time twice.
   */
  load(feedId: string, window: TimeWindow): Promise<StoredTimeline | null> {
    return this.db.transaction(async (sql) => {
      await sql.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const timeline = await transaction(sql).loadTimeline(feedId);
      if (timeline === null) return null;
      const range = [feedId, iso(window.from), iso(window.to)];
      const segments = await sql.query<SegmentRow>(
        `SELECT evse_key AS "evseKey", from_at AS "fromAt", to_at AS "toAt", status, description
         FROM health.status_segment WHERE feed_id = $1 AND from_at < $3 AND to_at > $2
         ORDER BY evse_key COLLATE "C", from_at`,
        range,
      );
      const coverage = await sql.query<CoverageRow>(
        `SELECT from_at AS "fromAt", to_at AS "toAt" FROM health.coverage_segment
         WHERE feed_id = $1 AND from_at < $3 AND to_at > $2 ORDER BY from_at`,
        range,
      );
      return {
        timeline,
        segments: segments.rows.map(
          (r): StatusSegment => ({
            evseKey: r.evseKey,
            from: instant(r.fromAt),
            to: instant(r.toAt),
            status: r.status,
            description: r.description,
          }),
        ),
        coverage: coverage.rows.map(
          (r): CoverageSegment => ({ from: instant(r.fromAt), to: instant(r.toAt) }),
        ),
      };
    });
  }
}
