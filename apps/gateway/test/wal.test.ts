import { appendFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { decode, encode } from '../src/wal/codec.ts';
import { Wal } from '../src/wal/wal.ts';

const dirs: string[] = [];
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'csp-wal-'));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const opts = (dir: string, over: Partial<{ maxBytes: number; segmentBytes: number }> = {}) => ({
  dir,
  maxBytes: over.maxBytes ?? 10_000_000,
  segmentBytes: over.segmentBytes ?? 1_000_000,
  groupCommitMs: 1,
});
const all = async (wal: Wal) => {
  const out: string[] = [];
  let pos = wal.position();
  for (;;) {
    const r = await wal.read(pos, { maxEntries: 1000, maxBytes: 64 * 1024 });
    if (r.entries.length === 0 && r.next.segment === pos.segment && r.next.offset === pos.offset)
      return { out, pos };
    out.push(...r.entries.map((e) => e.value));
    pos = r.next;
  }
};

describe('WAL codec', () => {
  it('round-trips any key/value and detects every truncation and bit flip', async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 2000 }),
        fc.nat(),
        (key, value, cut) => {
          const buf = encode({ key, value });
          expect(decode(buf).entries).toEqual([{ key, value }]);
          const truncated = buf.subarray(0, cut % buf.length);
          expect(decode(truncated).entries).toEqual([]);
          const flipped = Buffer.from(buf);
          const i = 8 + (cut % (buf.length - 8));
          flipped[i] = (flipped[i] ?? 0) ^ 0x40;
          expect(decode(flipped).stop).toBe('corrupt');
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('Wal', () => {
  it('acknowledges, reads in order across segment rotation, and deletes shipped segments', async () => {
    const dir = await tempDir();
    const wal = await Wal.open(opts(dir, { segmentBytes: 2_000 }));
    for (let i = 0; i < 300; i++) {
      expect(wal.offer({ key: 'CP-1', value: `frame-${i}` })).toBe(true);
      if (i % 50 === 49) await wal.flush(); // a group never spans segments; rotation is between groups
    }
    const { out, pos } = await all(wal);
    expect(out).toEqual(Array.from({ length: 300 }, (_, i) => `frame-${i}`));
    expect((await readdir(dir)).filter((f) => f.endsWith('.wal')).length).toBeGreaterThan(1);
    await wal.commit(pos);
    expect((await readdir(dir)).filter((f) => f.endsWith('.wal'))).toHaveLength(1);
    expect(wal.backlogBytes()).toBe(0);
    await wal.close();
  });

  it('resumes from the checkpoint after a restart and truncates a torn tail', async () => {
    const dir = await tempDir();
    const a = await Wal.open(opts(dir));
    for (let i = 0; i < 10; i++) a.offer({ key: 'CP-1', value: `f${i}` });
    await a.flush();
    const first = await a.read(a.position(), { maxEntries: 4, maxBytes: 1 << 20 });
    await a.commit(first.next);
    await a.close();
    const segment = (await readdir(dir)).find((f) => f.endsWith('.wal'));
    if (!segment) throw new Error('no segment');
    await appendFile(join(dir, segment), encode({ key: 'CP-1', value: 'torn' }).subarray(0, 11)); // crash mid-write

    const b = await Wal.open(opts(dir));
    const { out } = await all(b);
    expect(out).toEqual(['f4', 'f5', 'f6', 'f7', 'f8', 'f9']);
    b.offer({ key: 'CP-1', value: 'after-restart' });
    await b.flush();
    expect((await all(b)).out.at(-1)).toBe('after-restart');
    await b.close();
  });

  it('refuses offers beyond its bound instead of blocking or growing', async () => {
    const dir = await tempDir();
    const wal = await Wal.open(opts(dir, { maxBytes: 1_000 }));
    const results = Array.from({ length: 100 }, (_, i) => wal.offer({ key: 'CP-1', value: `frame-${i}` }));
    expect(results.filter(Boolean).length).toBeGreaterThan(0);
    expect(results.at(-1)).toBe(false);
    expect(wal.stats().refusedEntries).toBe(results.filter((r) => !r).length);
    await wal.flush();
    expect(wal.stats().diskBytes).toBeLessThanOrEqual(1_000);
    await wal.close();
  });

  it('only exposes acknowledged (fsynced) entries to readers', async () => {
    const dir = await tempDir();
    const wal = await Wal.open({ ...opts(dir), groupCommitMs: 10_000 });
    wal.offer({ key: 'CP-1', value: 'queued' });
    expect((await wal.read(wal.position(), { maxEntries: 10, maxBytes: 1 << 20 })).entries).toEqual([]);
    await wal.flush();
    expect((await wal.read(wal.position(), { maxEntries: 10, maxBytes: 1 << 20 })).entries).toHaveLength(1);
    await wal.close();
  });
});
