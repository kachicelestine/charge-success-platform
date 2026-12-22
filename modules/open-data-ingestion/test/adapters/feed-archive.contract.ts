import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FeedLog, PollRecord, RawArchive } from '../../src/application/ports/feed-archive.ts';
import type { FeedEvent } from '../../src/domain/feed-snapshot.ts';
import { FeedId } from '../../src/domain/feed-snapshot.ts';
import { at, FEED, T0 } from '../support.ts';

const OTHER = FeedId.of('uk-other');

export const polledEvent = (seq: number, polledAt: number): FeedEvent => ({
  type: 'FeedPolled',
  feedId: FEED,
  seq,
  polledAt: at(polledAt),
  outcome: 'Complete',
  failure: null,
  durationMs: 10,
  evses: 0,
  changed: 0,
  rejected: 0,
  freshness: null,
  retryAfterMs: null,
});

/** Reads a feed's whole log, for assertions. */
export const readAll = async (log: FeedLog, feedId = FEED): Promise<PollRecord[]> => {
  const out: PollRecord[] = [];
  for await (const r of log.read(feedId)) out.push(r);
  return out;
};

export const record = (seq: number, polledAt: number): PollRecord => ({
  feedId: FEED,
  polledAt: at(polledAt),
  pages: [
    {
      url: 'https://feed.example/locations',
      httpStatus: 200,
      notModified: false,
      bytes: 2,
      sha256: 'a'.repeat(64),
    },
  ],
  events: [polledEvent(seq, polledAt)],
});

/** One behaviour for every FeedLog and RawArchive: the fakes and the file adapters must agree. */
export const feedArchiveContract = (
  name: string,
  make: () => Promise<{ log: FeedLog; archive: RawArchive }>,
) =>
  describe(`${name} (archive contract)`, () => {
    it('loads nothing for a feed that has never been polled', async () => {
      const { log } = await make();
      expect(await readAll(log)).toEqual([]);
    });

    it('loads records in the order they were appended, across UTC days, for that feed only', async () => {
      const { log } = await make();
      const day = 86_400_000;
      const records = [record(1, T0), record(2, T0 + 60_000), record(3, T0 + day)];
      for (const r of records) await log.append(r);
      if (OTHER.ok) await log.append({ ...record(1, T0), feedId: OTHER.value, events: [] });
      expect(await readAll(log)).toEqual(records);
    });

    it('repairing a whole log changes nothing, and appends carry on after it', async () => {
      const { log } = await make();
      await log.repair(FEED);
      await log.append(record(1, T0));
      await log.repair(FEED);
      await log.append(record(2, T0 + 60_000));
      expect(await readAll(log)).toEqual([record(1, T0), record(2, T0 + 60_000)]);
    });

    it('loads records in the order they were appended even when the clock went back across midnight', async () => {
      const { log } = await make();
      const records = [record(1, T0 + 86_400_000), record(2, T0)];
      for (const r of records) await log.append(r);
      expect(await readAll(log)).toEqual(records);
    });

    it('stores a body once per content and reads it back unchanged', async () => {
      const { archive } = await make();
      const body = new TextEncoder().encode('{"data":[]}');
      const page = { url: 'https://feed.example/locations', httpStatus: 200, notModified: false, body };
      const [a] = await archive.save(FEED, [page]);
      const [b] = await archive.save(FEED, [{ ...page, httpStatus: 304, notModified: true }]);
      expect(a?.sha256).toBe(b?.sha256);
      expect(a?.sha256).toBe(createHash('sha256').update(body).digest('hex'));
      expect(a).toMatchObject({ bytes: body.byteLength, httpStatus: 200, notModified: false });
      expect(b).toMatchObject({ httpStatus: 304, notModified: true });
      expect(a).not.toHaveProperty('reused');
      expect(await archive.read(FEED, a?.sha256 ?? '')).toEqual(body);
      expect(await archive.read(FEED, 'f'.repeat(64))).toBeNull();
    });

    it('records a body an earlier poll read and this one reused, stored once', async () => {
      const { archive } = await make();
      const body = new TextEncoder().encode('{"table":[]}');
      const page = { url: 'https://feed.example/table', httpStatus: 200, notModified: false, body };
      const [fresh] = await archive.save(FEED, [page]);
      const [again] = await archive.save(FEED, [{ ...page, reused: true }]);
      expect(again).toEqual({ ...fresh, reused: true });
      expect(await archive.read(FEED, again?.sha256 ?? '')).toEqual(body);
    });
  });
