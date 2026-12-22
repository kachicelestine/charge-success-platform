import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFeedLog, FeedLogWriterStopped } from '../../src/adapters/outbound/file-feed-log.ts';
import { FEED, T0 } from '../support.ts';
import { readAll, record } from './feed-archive.contract.ts';

// Disk faults on demand: an append that writes a prefix and then fails (as a full disk or a file
// size limit does), and a rollback that can't open the file.
const faults = vi.hoisted(() => ({ append: false, rollback: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof real.open = async (path, flags, mode) => {
    if (faults.rollback && flags === 'r+')
      throw Object.assign(new Error('EIO: cannot open'), { code: 'EIO' });
    const fh = await real.open(path, flags, mode);
    if (faults.append && flags === 'a+') {
      faults.append = false;
      const appendFile = fh.appendFile.bind(fh);
      fh.appendFile = async (data) => {
        await appendFile(String(data).slice(0, 25));
        throw Object.assign(new Error('EFBIG: file too large'), { code: 'EFBIG' });
      };
    }
    return fh;
  };
  return { ...real, open, default: { ...real, open } };
});

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
beforeEach(() => {
  faults.append = false;
  faults.rollback = false;
});
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'csp-open-data-'));
  dirs.push(d);
  return d;
};
const line = (r: ReturnType<typeof record>) => `${JSON.stringify({ v: 1, ...r })}\n`;

describe('file feed log, when an append fails part-way', () => {
  it('cuts the file back to where it was, so the retry appends to a clean file', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    faults.append = true;
    await expect(log.append(record(2, T0 + 60_000))).rejects.toThrow('EFBIG');
    expect(await readFile(join(d, 'log', FEED, '2026-12-22.ndjson'), 'utf8')).toBe(line(record(1, T0)));
    await log.append(record(2, T0 + 60_000));
    expect(await readAll(createFileFeedLog(d))).toEqual([record(1, T0), record(2, T0 + 60_000)]);
  });

  it('stops for good if the file cannot be cut back; a restart repairs it', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    faults.append = true;
    faults.rollback = true;
    await expect(log.append(record(2, T0 + 60_000))).rejects.toBeInstanceOf(FeedLogWriterStopped);
    faults.rollback = false;
    // Nothing more is written after the damaged prefix, even once the disk recovers.
    await expect(log.append(record(2, T0 + 60_000))).rejects.toThrow(/restart to repair the log/);

    const torn: number[] = [];
    const restarted = createFileFeedLog(d, { onTornTail: (_file, bytes) => torn.push(bytes) });
    await restarted.repair(FEED);
    expect(torn).toEqual([25]);
    expect(await readAll(restarted)).toEqual([record(1, T0)]);
    await restarted.append(record(2, T0 + 60_000));
    expect(await readAll(restarted)).toEqual([record(1, T0), record(2, T0 + 60_000)]);
  });
});
