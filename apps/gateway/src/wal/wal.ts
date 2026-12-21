import { EventEmitter } from 'node:events';
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { decode, encode, type WalEntry } from './codec.ts';

/** A position in the log: segment number and byte offset within it. */
export type WalPosition = { readonly segment: number; readonly offset: number };

export type WalOptions = {
  readonly dir: string;
  /** Hard bound on bytes on disk plus bytes queued in memory. Beyond it, offers are refused. */
  readonly maxBytes: number;
  readonly segmentBytes: number;
  /** Group commit window: entries offered within it share one write and one fsync. */
  readonly groupCommitMs: number;
};

export type WalStats = {
  readonly diskBytes: number;
  readonly queuedBytes: number;
  readonly durableEntries: number;
  readonly refusedEntries: number;
};

const SEGMENT = /^(\d{20})\.wal$/;
const segmentName = (n: number) => `${String(n).padStart(20, '0')}.wal`;
const CHECKPOINT = 'checkpoint.json';

/** Read-write without O_APPEND (Windows refuses ftruncate on append handles); writes are positioned. */
const openSegment = async (path: string): Promise<FileHandle> => {
  try {
    return await open(path, 'r+');
  } catch {
    return open(path, 'w+');
  }
};

/**
 * The gateway's write-ahead log for mirrored frames.
 *
 * Contract (docs/adr/0007-wal-durability.md):
 * - `offer` never blocks and never throws: the charging path calls it. It returns false when the
 *   log is full, and the caller records a MirrorGap instead.
 * - An entry is **acknowledged** once its group commit has been written and fsynced. Only
 *   acknowledged entries are visible to readers, and an acknowledged entry is never lost: it
 *   stays on disk until a reader commits a position past it.
 * - After a crash, `open` truncates the torn tail of the last segment (CRC or length mismatch).
 */
export class Wal {
  private readonly opts: WalOptions;
  private readonly events = new EventEmitter();
  private queue: Buffer[] = [];
  private queuedBytes = 0;
  private diskBytes = 0;
  private active: { n: number; fh: FileHandle; size: number } | null = null;
  /** End of acknowledged data in the active segment. */
  private durableEnd: WalPosition = { segment: 1, offset: 0 };
  private flushing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private failed: unknown = null;
  private durableEntries = 0;
  private refusedEntries = 0;
  private checkpoint: WalPosition = { segment: 1, offset: 0 };

  private constructor(opts: WalOptions) {
    this.opts = opts;
  }

  static async open(opts: WalOptions): Promise<Wal> {
    const wal = new Wal(opts);
    await wal.recover();
    return wal;
  }

  private async segments(): Promise<number[]> {
    const names = await readdir(this.opts.dir);
    return names
      .flatMap((n) => {
        const m = SEGMENT.exec(n);
        return m?.[1] ? [Number(m[1])] : [];
      })
      .sort((a, b) => a - b);
  }

  private async recover(): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true });
    try {
      const raw = JSON.parse(await readFile(join(this.opts.dir, CHECKPOINT), 'utf8'));
      if (Number.isSafeInteger(raw.segment) && Number.isSafeInteger(raw.offset)) this.checkpoint = raw;
    } catch {
      // no checkpoint yet: ship from the first segment
    }
    const segs = await this.segments();
    const last = segs[segs.length - 1] ?? this.checkpoint.segment;
    for (const n of segs) this.diskBytes += (await stat(join(this.opts.dir, segmentName(n)))).size;
    const fh = await openSegment(join(this.opts.dir, segmentName(last)));
    try {
      const content = await fh.readFile();
      const { consumed } = decode(content);
      if (consumed < content.length) {
        await fh.truncate(consumed); // torn tail from a crash: those entries were never acknowledged
        await fh.datasync();
        this.diskBytes -= content.length - consumed;
      }
      this.active = { n: last, fh, size: consumed };
    } catch (e) {
      await fh.close();
      throw e;
    }
    const consumed = this.active.size;
    this.durableEnd = { segment: last, offset: consumed };
    if (this.checkpoint.segment > last) this.checkpoint = { segment: last, offset: consumed };
  }

  /** Non-blocking append for the charging path. False means "full": record a gap. */
  offer(entry: WalEntry): boolean {
    if (this.failed !== null) {
      this.refusedEntries++;
      return false;
    }
    const buf = encode(entry);
    if (this.diskBytes + this.queuedBytes + buf.length > this.opts.maxBytes) {
      this.refusedEntries++;
      return false;
    }
    this.queue.push(buf);
    this.queuedBytes += buf.length;
    if (this.queuedBytes >= 1024 * 1024) this.schedule(0);
    else this.schedule(this.opts.groupCommitMs);
    return true;
  }

  private schedule(ms: number): void {
    if (this.timer !== null && ms > 0) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, ms);
  }

  /** Writes and fsyncs everything queued so far. Resolves when it is acknowledged. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing;
    if (this.queue.length === 0) return;
    this.flushing = this.commitGroup().finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  private async commitGroup(): Promise<void> {
    const group = this.queue;
    const bytes = this.queuedBytes;
    this.queue = [];
    this.queuedBytes = 0;
    try {
      let active = this.active;
      if (!active) throw new Error('WAL is closed');
      if (active.size > 0 && active.size + bytes > this.opts.segmentBytes) active = await this.rotate();
      await active.fh.writev(group, active.size);
      await active.fh.datasync();
      active.size += bytes;
      this.diskBytes += bytes;
      this.durableEntries += group.length;
      this.durableEnd = { segment: active.n, offset: active.size };
      this.events.emit('durable');
    } catch (e) {
      // Disk failure: stop accepting (callers record gaps) rather than pretend durability.
      this.failed = e;
      this.refusedEntries += group.length;
      this.events.emit('failed', e);
    }
  }

  private async rotate() {
    const old = this.active;
    if (!old) throw new Error('WAL is closed');
    await old.fh.close();
    const n = old.n + 1;
    const fh = await openSegment(join(this.opts.dir, segmentName(n)));
    this.active = { n, fh, size: 0 };
    return this.active;
  }

  /** Reads acknowledged entries from `from`, up to the limits. */
  async read(
    from: WalPosition,
    limits: { readonly maxEntries: number; readonly maxBytes: number },
  ): Promise<{ entries: WalEntry[]; next: WalPosition }> {
    let pos = from;
    for (;;) {
      const end = this.durableEnd;
      if (pos.segment > end.segment || (pos.segment === end.segment && pos.offset >= end.offset)) {
        return { entries: [], next: pos };
      }
      const limit = pos.segment === end.segment ? end.offset : Number.POSITIVE_INFINITY;
      const path = join(this.opts.dir, segmentName(pos.segment));
      let fh: FileHandle;
      try {
        fh = await open(path, 'r');
      } catch {
        pos = { segment: pos.segment + 1, offset: 0 }; // never created (rotation gap)
        continue;
      }
      try {
        const size = Math.min((await fh.stat()).size, limit);
        if (pos.offset >= size) {
          if (pos.segment < end.segment) {
            pos = { segment: pos.segment + 1, offset: 0 };
            continue;
          }
          return { entries: [], next: pos };
        }
        const length = Math.min(size - pos.offset, limits.maxBytes);
        const buf = Buffer.allocUnsafe(length);
        await fh.read(buf, 0, length, pos.offset);
        let d = decode(buf, limits.maxEntries);
        if (d.entries.length === 0 && d.stop === 'incomplete') {
          // One entry larger than maxBytes: read exactly that entry.
          const whole = Buffer.allocUnsafe(8 + buf.readUInt32LE(0));
          await fh.read(whole, 0, whole.length, pos.offset);
          d = decode(whole, 1);
        }
        if (d.stop === 'corrupt' && d.entries.length === 0) {
          throw new Error(`WAL corruption at segment ${pos.segment} offset ${pos.offset}`);
        }
        return { entries: d.entries, next: { segment: pos.segment, offset: pos.offset + d.consumed } };
      } finally {
        await fh.close();
      }
    }
  }

  /** Where the reader resumes after a restart. */
  position(): WalPosition {
    return this.checkpoint;
  }

  /** Records that everything before `pos` is shipped, durably, and deletes shipped segments. */
  async commit(pos: WalPosition): Promise<void> {
    const tmp = join(this.opts.dir, `${CHECKPOINT}.tmp`);
    await writeFile(tmp, JSON.stringify(pos), { flush: true });
    await rename(tmp, join(this.opts.dir, CHECKPOINT));
    this.checkpoint = pos;
    for (const n of await this.segments()) {
      if (n >= pos.segment) break;
      const path = join(this.opts.dir, segmentName(n));
      const { size } = await stat(path);
      await rm(path);
      this.diskBytes -= size;
    }
  }

  /** Resolves on the next group commit (or after `ms`), so readers can wait instead of polling hot. */
  waitForData(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.events.once('durable', done);
    });
  }

  /** Bytes acknowledged but not yet committed by the reader. */
  backlogBytes(): number {
    // Segments before the checkpoint's are deleted, so disk bytes start at the checkpoint segment.
    return Math.max(0, this.diskBytes - this.checkpoint.offset);
  }

  stats(): WalStats {
    return {
      diskBytes: this.diskBytes,
      queuedBytes: this.queuedBytes,
      durableEntries: this.durableEntries,
      refusedEntries: this.refusedEntries,
    };
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush();
    await this.active?.fh.close();
    this.active = null;
  }
}
