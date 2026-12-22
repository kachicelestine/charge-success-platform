import { open, readdir, readFile, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import type { FeedLog, PollRecord } from '../../application/ports/feed-archive.ts';
import type { FeedId } from '../../domain/feed-snapshot.ts';
import { durableDirectories, syncDir } from './durable-file.ts';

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
 * An append failed and the file couldn't be put back as it was, so this writer refuses every
 * further append. Restart: start-up cuts off the half-written line and the log is whole again.
 */
export class FeedLogWriterStopped extends Error {
  override readonly name = 'FeedLogWriterStopped';
}

const dayOf = (polledAt: number): string => new Date(polledAt).toISOString().slice(0, 10);

/**
 * The poll log as newline-delimited JSON: `<dir>/log/<feed>/<YYYY-MM-DD>.ndjson`, one line per poll,
 * named by the poll's UTC day. Each append is one write followed by fsync, so a crash can only ever
 * leave a half-written last line. Start-up cuts that line off: the poll it belonged to was never
 * acknowledged, and its state change never happened.
 *
 * Reading day files in name order must give the order of appends, so a record is never written to
 * a day before the newest file: if the clock is set back across midnight, the record goes into the
 * newest file. And an append that fails part-way is undone (the file is cut back to where it was
 * and synced) before the error is reported, so the retry appends to a clean file.
 */
export const createFileFeedLog = (dir: string, options: FileFeedLogOptions = {}): FeedLog => {
  const folderOf = (feedId: FeedId): string => join(dir, 'log', feedId);
  const ensureDir = durableDirectories(dir);
  const newestDay = new Map<FeedId, string>();
  const durableFiles = new Set<string>();
  let stopped: string | null = null;

  const dayFilesOf = async (folder: string): Promise<string[]> => {
    try {
      return (await readdir(folder)).filter((n) => DAY_FILE.test(n)).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  };

  const fileFor = async (record: PollRecord): Promise<string> => {
    const folder = folderOf(record.feedId);
    let day = newestDay.get(record.feedId);
    if (day === undefined) day = (await dayFilesOf(folder)).at(-1)?.slice(0, 10) ?? '';
    // ISO days compare as strings. A poll dated before the newest file joins the newest file.
    const polledDay = dayOf(record.polledAt);
    if (polledDay > day) day = polledDay;
    newestDay.set(record.feedId, day);
    return join(folder, `${day}.ndjson`);
  };

  /** Cuts the file back to `size` and syncs it; on failure the writer stops for good. */
  const rollBack = async (file: string, size: number, cause: unknown): Promise<void> => {
    try {
      const fh = await open(file, 'r+');
      try {
        await fh.truncate(size);
        await fh.sync();
      } finally {
        await fh.close();
      }
    } catch (e) {
      stopped = `${file} could not be cut back to ${size} bytes after a failed append`;
      throw new FeedLogWriterStopped(stopped, { cause: new AggregateError([cause, e]) });
    }
  };

  return {
    async *read(feedId: FeedId): AsyncGenerator<PollRecord> {
      const folder = folderOf(feedId);
      // One day file in memory at a time, so start-up memory doesn't grow with the length of the run.
      for (const name of await dayFilesOf(folder)) {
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
      if (stopped !== null) throw new FeedLogWriterStopped(`${stopped}; restart to repair the log`);
      const folder = folderOf(record.feedId);
      await ensureDir(folder);
      const file = await fileFor(record);
      const fh = await open(file, 'a');
      let size: number;
      try {
        size = (await fh.stat()).size;
      } catch (e) {
        await fh.close();
        throw e;
      }
      try {
        try {
          await fh.appendFile(`${JSON.stringify({ v: FORMAT, ...record })}\n`);
          await fh.sync();
        } finally {
          await fh.close();
        }
        // A file this process hasn't synced the folder for (new, or left by a failed attempt) needs it.
        if (!durableFiles.has(file)) {
          await syncDir(folder);
          durableFiles.add(file);
        }
      } catch (e) {
        await rollBack(file, size, e);
        throw e;
      }
    },
  };
};
