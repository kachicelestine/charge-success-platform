import type { ArchivedPage, FeedLog, PollRecord, RawArchive } from '../../application/ports/feed-archive.ts';
import type { RawPage } from '../../application/ports/feed-source.ts';
import type { FeedId } from '../../domain/feed-snapshot.ts';

/** A small, stable digest for tests. The file archive uses SHA-256; this only needs to be content-derived. */
const digest = (body: Uint8Array): string => {
  let h = 0xcbf29ce484222325n;
  for (const b of body) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return h.toString(16).padStart(64, '0');
};

/** In-memory fakes of the archive ports, for use-case tests. They keep records as given (a deep copy). */
export class InMemoryRawArchive implements RawArchive {
  readonly bodies = new Map<string, Uint8Array>();
  async save(feedId: FeedId, pages: readonly RawPage[]): Promise<readonly ArchivedPage[]> {
    return pages.map((p) => {
      const sha = digest(p.body);
      this.bodies.set(`${feedId}/${sha}`, p.body.slice());
      return {
        url: p.url,
        httpStatus: p.httpStatus,
        notModified: p.notModified,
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
  async load(feedId: FeedId): Promise<readonly PollRecord[]> {
    return this.records.filter((r) => r.feedId === feedId).map((r) => structuredClone(r));
  }
  async append(record: PollRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }
}
