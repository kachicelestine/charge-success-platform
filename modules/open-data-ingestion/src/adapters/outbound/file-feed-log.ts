import { mkdir, open, readdir, readFile, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import type { FeedLog, PollRecord } from '../../application/ports/feed-archive.ts';
import type { FeedId } from '../../domain/feed-snapshot.ts';
import { syncDir } from './durable-file.ts';

const FORMAT = 1;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.ndjson$/;

export type FileFeedLogOptions = {
  /** Told when start-up cut off a record that a crash left half-written. */
  readonly onTornTail?: (file: string, droppedBytes: number) => void;
};

/** A complete record that can't be read: the disk was damaged or the file was edited. Never guessed past. */
export class FeedLogCorrupted extends Error {
  override readonly name = 'FeedLogCorrupted';
}

/**
 * The poll log as newline-delimited JSON: `<dir>/log/<feed>/<YYYY-MM-DD>.ndjson`, one line per poll,
 * named by the poll's UTC day. Each append is one write followed by fsync, so a crash can only ever
 * leave a half-written last line. Start-up cuts that line off: the poll it belonged to was never
 * acknowledged, and its state change never happened.
 */
export const createFileFeedLog = (dir: string, options: FileFeedLogOptions = {}): FeedLog => {
  const folderOf = (feedId: FeedId): string => join(dir, 'log', feedId);
  return {
    async *read(feedId: FeedId): AsyncGenerator<PollRecord> {
      const folder = folderOf(feedId);
      let names: string[];
      try {
        names = (await readdir(folder)).filter((n) => DAY_FILE.test(n)).sort();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw e;
      }
      // One day file in memory at a time, so start-up memory doesn't grow with the length of the run.
      for (const name of names) {
        const file = join(folder, name);
        const buf = await readFile(file);
        const end = buf.lastIndexOf(0x0a) + 1;
        if (end < buf.length) {
          await truncate(file, end);
          options.onTornTail?.(file, buf.length - end);
        }
        const lines = buf.subarray(0, end).toString('utf8').split('\n');
        for (const [i, line] of lines.entries()) {
          if (line === '') continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            throw new FeedLogCorrupted(`${file}:${i + 1} is not JSON`);
          }
          const r = parsed as { v?: unknown; feedId?: unknown; events?: unknown };
          if (r.v !== FORMAT || r.feedId !== feedId || !Array.isArray(r.events))
            throw new FeedLogCorrupted(`${file}:${i + 1} is not a format-${FORMAT} record for ${feedId}`);
          const { v: _v, ...record } = parsed as PollRecord & { v: number };
          yield record;
        }
      }
    },

    async append(record: PollRecord): Promise<void> {
      const folder = folderOf(record.feedId);
      await mkdir(folder, { recursive: true });
      const file = join(folder, `${new Date(record.polledAt).toISOString().slice(0, 10)}.ndjson`);
      const isNew = await stat(file).then(
        () => false,
        () => true,
      );
      const fh = await open(file, 'a');
      try {
        await fh.appendFile(`${JSON.stringify({ v: FORMAT, ...record })}\n`);
        await fh.sync();
      } finally {
        await fh.close();
      }
      if (isNew) await syncDir(folder);
    },
  };
};
