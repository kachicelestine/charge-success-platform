import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PublishCheckpoint } from '../../application/ports/observation-publisher.ts';
import type { FeedId } from '../../domain/feed-snapshot.ts';
import { durableDirectories, writeDurably } from './durable-file.ts';

const FORMAT = 1;

/** A checkpoint file that can't be read: never guessed at, because guessing low re-sends and high skips. */
export class PublishCheckpointCorrupted extends Error {
  override readonly name = 'PublishCheckpointCorrupted';
}

/**
 * The published high-water mark per feed: `<dir>/published/<feed>.json`,
 * `{"v":1,"seq":N,"destination":"…"}`, replaced atomically (temp file, fsync, rename), so a crash
 * leaves the old value or the new one.
 */
export const createFilePublishCheckpoint = (dir: string): PublishCheckpoint => {
  const pathOf = (feedId: FeedId): string => join(dir, 'published', `${feedId}.json`);
  const ensureDir = durableDirectories(dir);
  return {
    async read(feedId) {
      let text: string;
      try {
        text = await readFile(pathOf(feedId), 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new PublishCheckpointCorrupted(`${pathOf(feedId)} is not JSON`);
      }
      const c = parsed as { v?: unknown; seq?: unknown; destination?: unknown };
      if (
        c.v !== FORMAT ||
        typeof c.seq !== 'number' ||
        !Number.isInteger(c.seq) ||
        c.seq < 0 ||
        typeof c.destination !== 'string'
      )
        throw new PublishCheckpointCorrupted(`${pathOf(feedId)} is not a format-${FORMAT} checkpoint`);
      return { seq: c.seq, destination: c.destination };
    },
    async write(feedId, { seq, destination }) {
      const path = pathOf(feedId);
      await ensureDir(dirname(path));
      await writeDurably(
        path,
        new TextEncoder().encode(`${JSON.stringify({ v: FORMAT, seq, destination })}\n`),
      );
    },
  };
};
