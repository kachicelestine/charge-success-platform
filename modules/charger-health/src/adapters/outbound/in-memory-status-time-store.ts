import { err, ok, type Result } from '@csp/shared-kernel';
import type {
  StatusTimeReadModel,
  StatusTimeTransaction,
  StatusTimeUnitOfWork,
  StoredTimeline,
  TimelineConflict,
} from '../../application/ports/status-time-store.ts';
import type { CoverageSegment, FeedTimeline, StatusSegment } from '../../domain/feed-timeline.ts';
import type { TimeWindow } from '../../domain/status-time.ts';

/** Code-unit order: the same as Postgres COLLATE "C", so both adapters sort identically. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const overlaps = (s: { from: number; to: number }, w: TimeWindow) => s.from < w.to && s.to > w.from;

/**
 * In-memory unit of work and read model for status time; same semantics as the Postgres store.
 * Units of work run one at a time: two that load the same version can't both commit and append the
 * same segments twice. Postgres gets the same guarantee from the row lock on `saveTimeline`.
 */
export class InMemoryStatusTimeStore implements StatusTimeUnitOfWork, StatusTimeReadModel {
  readonly timelines = new Map<string, FeedTimeline>();
  readonly segments = new Map<string, StatusSegment[]>();
  readonly coverage = new Map<string, CoverageSegment[]>();
  private queue: Promise<unknown> = Promise.resolve();

  run<T, E>(work: (tx: StatusTimeTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const next = this.queue.then(() => this.runAlone(work));
    // A failed unit of work releases the queue too.
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async runAlone<T, E>(
    work: (tx: StatusTimeTransaction) => Promise<Result<T, E>>,
  ): Promise<Result<T, E>> {
    const timelines = new Map<string, FeedTimeline>();
    const segments: [string, StatusSegment][] = [];
    const coverage: [string, CoverageSegment][] = [];
    const tx: StatusTimeTransaction = {
      loadTimeline: async (id) => timelines.get(id) ?? this.timelines.get(id) ?? null,
      saveTimeline: async (s, expected): Promise<Result<void, TimelineConflict>> => {
        const current = timelines.get(s.feedId) ?? this.timelines.get(s.feedId);
        if ((current?.version ?? 0) !== expected)
          return err({ kind: 'ConcurrencyConflict', feedId: s.feedId });
        timelines.set(s.feedId, { ...s, version: expected + 1 });
        return ok(undefined);
      },
      project: async (feedId, ss, cs) => {
        for (const s of ss) segments.push([feedId, s]);
        for (const c of cs) coverage.push([feedId, c]);
      },
    };
    const result = await work(tx);
    if (result.ok) {
      for (const [k, v] of timelines) this.timelines.set(k, v);
      // Appended in place: a week of one feed is hundreds of thousands of segments.
      const append = <V>(into: Map<string, V[]>, feedId: string, v: V) => {
        const list = into.get(feedId);
        if (list) list.push(v);
        else into.set(feedId, [v]);
      };
      for (const [feedId, s] of segments) append(this.segments, feedId, s);
      for (const [feedId, c] of coverage) append(this.coverage, feedId, c);
    }
    return result;
  }

  async feeds(): Promise<readonly string[]> {
    return [...this.timelines.keys()].sort(byCode);
  }

  async load(feedId: string, window: TimeWindow): Promise<StoredTimeline | null> {
    const timeline = this.timelines.get(feedId);
    if (timeline === undefined) return null;
    return {
      timeline,
      segments: (this.segments.get(feedId) ?? [])
        .filter((s) => overlaps(s, window))
        .sort((a, b) => byCode(a.evseKey, b.evseKey) || a.from - b.from),
      coverage: (this.coverage.get(feedId) ?? [])
        .filter((c) => overlaps(c, window))
        .sort((a, b) => a.from - b.from),
    };
  }
}
