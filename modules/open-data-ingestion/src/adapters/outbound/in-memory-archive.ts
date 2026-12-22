import type { ArchivedPage, FeedLog, PollRecord, RawArchive } from '../../application/ports/feed-archive.ts';
import type { RawPage } from '../../application/ports/feed-source.ts';
import type { FeedId } from '../../domain/feed-snapshot.ts';
import { sha256Hex } from './file-raw-archive.ts';

/** In-memory fakes of the archive ports, for use-case tests. They keep records as given (a deep copy). */
export class InMemoryRawArchive implements RawArchive {
  readonly bodies = new Map<string, Uint8Array>();
  async save(feedId: FeedId, pages: readonly RawPage[]): Promise<readonly ArchivedPage[]> {
    return pages.map((p) => {
      // The real SHA-256, as the port promises, so the fake's records match the file adapter's.
      const sha = sha256Hex(p.body);
      this.bodies.set(`${feedId}/${sha}`, p.body.slice());
      return {
        url: p.url,
        httpStatus: p.httpStatus,
        notModified: p.notModified,
        ...(p.reused ? { reused: true as const } : {}),
        bytes: p.body.byteLength,
        sha256: sha,
      };
    });
  }
  async read(feedId: FeedId, sha256: string): Promise<Uint8Array | null> {
    return this.bodies.get(`${feedId}/${sha256}`)?.slice() ?? null;
  }
}

export class InMemoryFeedLog implements FeedLog {
  readonly records: PollRecord[] = [];
  /** Feeds repaired, in order; a fake log is never torn. */
  readonly repaired: FeedId[] = [];
  async *read(feedId: FeedId): AsyncGenerator<PollRecord> {
    for (const r of this.records) if (r.feedId === feedId) yield structuredClone(r);
  }
  async repair(feedId: FeedId): Promise<void> {
    this.repaired.push(feedId);
  }
  async append(record: PollRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }
}
