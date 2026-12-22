import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { durableDirectories, syncDir } from '../../src/adapters/outbound/durable-file.ts';
import {
  createFileFeedLog,
  FeedLogCorrupted,
  FeedLogWriterStopped,
} from '../../src/adapters/outbound/file-feed-log.ts';
import { createFileRawArchive, sha256Hex } from '../../src/adapters/outbound/file-raw-archive.ts';
import { InMemoryFeedLog, InMemoryRawArchive } from '../../src/adapters/outbound/in-memory-archive.ts';
import { FEED, T0 } from '../support.ts';
import { feedArchiveContract, readAll, record } from './feed-archive.contract.ts';

const dirs: string[] = [];
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'csp-open-data-'));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

feedArchiveContract('in-memory', async () => ({
  log: new InMemoryFeedLog(),
  archive: new InMemoryRawArchive(),
}));
feedArchiveContract('files', async () => {
  const d = await tempDir();
  return { log: createFileFeedLog(d), archive: createFileRawArchive(d) };
});

describe('file feed log', () => {
  const dayFile = (d: string) => join(d, 'log', FEED, '2026-12-22.ndjson');

  it('writes one versioned JSON line per poll, in a file named by the UTC day', async () => {
    const d = await tempDir();
    await createFileFeedLog(d).append(record(1, T0));
    const lines = (await readFile(dayFile(d), 'utf8')).split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ v: 1, feedId: FEED, polledAt: T0 });
    expect(lines[1]).toBe('');
  });

  it('repair cuts off a half-written last line left by a crash, and reports it', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    await appendFile(dayFile(d), '{"v":1,"feedId":"uk-te');
    const torn: [string, number][] = [];
    const reopened = createFileFeedLog(d, { onTornTail: (file, bytes) => torn.push([file, bytes]) });
    await reopened.repair(FEED);
    expect(torn).toEqual([[dayFile(d), 22]]);
    expect(await readAll(reopened)).toEqual([record(1, T0)]);
    // The file is repaired, so the next append starts on a clean line.
    await reopened.append(record(2, T0 + 60_000));
    expect(await readAll(reopened)).toEqual([record(1, T0), record(2, T0 + 60_000)]);
    await reopened.repair(FEED);
    expect(torn).toHaveLength(1);
  });

  it('reading never changes the file: a record still being written is skipped, not cut off', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    // What a reader sees while the writer is part-way through a large append.
    await appendFile(dayFile(d), '{"v":1,"feedId":"uk-te');
    const before = await readFile(dayFile(d));
    expect(await readAll(log)).toEqual([record(1, T0)]);
    expect(await readFile(dayFile(d))).toEqual(before);
  });

  it('refuses to append onto a half-written line, so a missed repair cannot glue two records', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    await appendFile(dayFile(d), '{"v":1,"feedId":"uk-te');
    const before = await readFile(dayFile(d));
    await expect(log.append(record(2, T0 + 60_000))).rejects.toBeInstanceOf(FeedLogWriterStopped);
    expect(await readFile(dayFile(d))).toEqual(before);
  });

  it('refuses to guess past a damaged complete line', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    await appendFile(dayFile(d), 'not json\n');
    await log.append(record(2, T0 + 60_000));
    await expect(readAll(log)).rejects.toBeInstanceOf(FeedLogCorrupted);
  });

  it('streams records day by day: earlier days arrive before a later damaged file is even read', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    await writeFile(join(d, 'log', FEED, '2026-12-23.ndjson'), 'not json\n');
    const seen: number[] = [];
    await expect(
      (async () => {
        for await (const r of log.read(FEED)) seen.push(r.events[0]?.seq ?? -1);
      })(),
    ).rejects.toBeInstanceOf(FeedLogCorrupted);
    expect(seen).toEqual([1]);
  });

  it('refuses a line from another format or another feed', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    await appendFile(dayFile(d), `${JSON.stringify({ ...record(2, T0), v: 2 })}\n`);
    await expect(readAll(log)).rejects.toThrow(/not a format-1 record/);
  });

  it('after the clock goes back across midnight, writes to the newest day file, also after a restart', async () => {
    const d = await tempDir();
    await createFileFeedLog(d).append(record(1, T0 + 86_400_000));
    await createFileFeedLog(d).append(record(2, T0));
    expect(await readdir(join(d, 'log', FEED))).toEqual(['2026-12-23.ndjson']);
    expect(await readAll(createFileFeedLog(d))).toEqual([record(1, T0 + 86_400_000), record(2, T0)]);
  });

  it('ignores files that are not day files', async () => {
    const d = await tempDir();
    const log = createFileFeedLog(d);
    await log.append(record(1, T0));
    await writeFile(join(d, 'log', FEED, 'notes.txt'), 'hello');
    expect(await readAll(log)).toEqual([record(1, T0)]);
  });
});

describe('durable files', () => {
  it('skips the directory sync on Windows only; elsewhere a failure is an error', async () => {
    const missing = join(await tempDir(), 'missing');
    await expect(syncDir(missing, 'win32')).resolves.toBeUndefined();
    await expect(syncDir(missing, 'linux')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates nested directories under the root, and again after they are removed', async () => {
    const d = await tempDir();
    const ensure = durableDirectories(d);
    await ensure(join(d, 'raw', FEED, 'ab'));
    await ensure(join(d, 'raw', FEED, 'ab'));
    expect(await readdir(join(d, 'raw', FEED))).toEqual(['ab']);
    await ensure(join(d, 'log', FEED));
    expect((await readdir(d)).sort()).toEqual(['log', 'raw']);
  });
});

describe('file raw archive', () => {
  it('stores gzip bodies under their SHA-256 and leaves no temp files', async () => {
    const d = await tempDir();
    const body = new TextEncoder().encode('{"status_code":1000,"data":[]}');
    const [saved] = await createFileRawArchive(d).save(FEED, [
      { url: 'https://feed.example/locations', httpStatus: 200, notModified: false, body },
    ]);
    const sha = sha256Hex(body);
    expect(saved?.sha256).toBe(sha);
    const folder = join(d, 'raw', FEED, sha.slice(0, 2));
    expect(await readdir(folder)).toEqual([`${sha}.json.gz`]);
    const gz = await readFile(join(folder, `${sha}.json.gz`));
    expect([gz[0], gz[1]]).toEqual([0x1f, 0x8b]);
  });

  it('accepts a file an earlier process left behind, without writing it again', async () => {
    const d = await tempDir();
    const body = new TextEncoder().encode('{"data":[]}');
    const page = { url: 'https://feed.example/locations', httpStatus: 200, notModified: false, body };
    const [first] = await createFileRawArchive(d).save(FEED, [page]);
    const [again] = await createFileRawArchive(d).save(FEED, [page]);
    expect(again).toEqual(first);
    expect(await createFileRawArchive(d).read(FEED, first?.sha256 ?? '')).toEqual(body);
  });

  it('reads nothing for a name that is not a SHA-256', async () => {
    const d = await tempDir();
    expect(await createFileRawArchive(d).read(FEED, '../../etc/passwd')).toBeNull();
  });
});
