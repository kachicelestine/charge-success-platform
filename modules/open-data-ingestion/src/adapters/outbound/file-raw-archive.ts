import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { ArchivedPage, RawArchive } from '../../application/ports/feed-archive.ts';
import type { RawPage } from '../../application/ports/feed-source.ts';
import type { FeedId } from '../../domain/feed-snapshot.ts';
import { durableDirectories, syncDir, writeDurably } from './durable-file.ts';

const SHA256 = /^[0-9a-f]{64}$/;

export const sha256Hex = (body: Uint8Array): string => createHash('sha256').update(body).digest('hex');

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * Raw evidence on local disk, content-addressed: `<dir>/raw/<feed>/<aa>/<sha256>.json.gz`.
 * An unchanged page (a 304, or the same bytes again) is stored once. A page is acknowledged only
 * when its file and every directory entry leading to it are durable.
 */
export const createFileRawArchive = (dir: string): RawArchive => {
  const pathOf = (feedId: FeedId, sha: string): string =>
    join(dir, 'raw', feedId, sha.slice(0, 2), `${sha}.json.gz`);
  const ensureDir = durableDirectories(dir);
  // Files this process has made durable. One found on disk but not here may have been left by an
  // attempt whose directory sync failed, so its directory is synced before it is relied on.
  const durable = new Set<string>();
  return {
    async save(feedId: FeedId, pages: readonly RawPage[]): Promise<readonly ArchivedPage[]> {
      const out: ArchivedPage[] = [];
      for (const p of pages) {
        const sha = sha256Hex(p.body);
        const path = pathOf(feedId, sha);
        if (!durable.has(path)) {
          await ensureDir(dirname(path));
          if (await exists(path)) await syncDir(dirname(path));
          else await writeDurably(path, gzipSync(p.body, { level: 6 }));
          durable.add(path);
        }
        out.push({
          url: p.url,
          httpStatus: p.httpStatus,
          notModified: p.notModified,
          ...(p.reused ? { reused: true as const } : {}),
          bytes: p.body.byteLength,
          sha256: sha,
        });
      }
      return out;
    },
    async read(feedId: FeedId, sha256: string): Promise<Uint8Array | null> {
      if (!SHA256.test(sha256)) return null;
      try {
        return new Uint8Array(gunzipSync(await readFile(pathOf(feedId, sha256))));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
  };
};
