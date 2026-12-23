import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadCatalogue, loadConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'csp-catalogue-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const write = (name: string, body: unknown) => {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(body));
  return path;
};
const entry = (over: Record<string, unknown> = {}) => ({
  id: 'uk-1',
  format: 'ocpi-2.2.1-locations',
  url: 'https://feed.example/locations',
  intervalSeconds: 300,
  source: 'https://feed.example/open-data',
  ...over,
});

describe('feed catalogue', () => {
  it('the committed catalogues are valid, use neutral IDs and https, and poll no faster than every 5 minutes', () => {
    const feeds = loadCatalogue(loadConfig({}).catalogues, []);
    // uk-3 turned the collector away twice and is paused.
    expect(feeds.map((f) => [f.id, f.format.kind])).toEqual([
      ['uk-1', 'OcpiLocations'],
      ['uk-2', 'OcpiLocations'],
      ['uk-4', 'OcpiLocations'],
      ['fi-1', 'DatexAfir'],
    ]);
    for (const f of feeds) {
      expect(f.url.startsWith('https://')).toBe(true);
      expect(f.intervalSeconds).toBeGreaterThanOrEqual(300);
    }
  });

  it('the EU access point is read hourly for its table, and its licence and attribution are recorded', () => {
    const [fi] = loadCatalogue(loadConfig({}).catalogues, ['fi-1']);
    expect(fi?.format).toMatchObject({ kind: 'DatexAfir', tableRefreshSeconds: 3_600 });
    expect(fi?.clientNameHeader).toBe('Digitraffic-User');
    const committed = JSON.parse(readFileSync(new URL('../feeds/eu.json', import.meta.url), 'utf8'));
    expect(committed.feeds[0]).toMatchObject({
      licence: expect.stringContaining('CC BY 4.0'),
      attribution: 'Source: Fintraffic / digitraffic.fi, license CC 4.0 BY',
    });
  });

  it('reads a DATEX II AFIR entry with its table, refresh and client name header', () => {
    const path = write('eu.json', {
      feeds: [
        entry({
          id: 'xx-1',
          format: 'datex2-3.7-afir',
          url: 'https://nap.example/statuses',
          tableUrl: 'https://nap.example/table',
          tableRefreshSeconds: 3_600,
          clientNameHeader: 'X-Client-Name',
        }),
      ],
    });
    expect(loadCatalogue([path], [])).toEqual([
      {
        id: 'xx-1',
        format: { kind: 'DatexAfir', tableUrl: 'https://nap.example/table', tableRefreshSeconds: 3_600 },
        url: 'https://nap.example/statuses',
        intervalSeconds: 300,
        clientNameHeader: 'X-Client-Name',
      },
    ]);
  });

  it('refuses a format it does not know, and fields that belong to another format', () => {
    const datex = {
      format: 'datex2-3.7-afir',
      tableUrl: 'https://nap.example/table',
      tableRefreshSeconds: 3_600,
    };
    const path = write('formats.json', {
      feeds: [
        entry({ id: 'a-1', format: 'ocpi-2.1.1' }),
        entry({ id: 'a-2', tableUrl: 'https://feed.example/table' }),
        entry({ id: 'a-3', ...datex, tableUrl: 'http://nap.example/table' }),
        entry({ id: 'a-4', ...datex, tableRefreshSeconds: 60 }),
        entry({ id: 'a-5', ...datex, tableUrl: undefined }),
      ],
    });
    const problems = (() => {
      try {
        loadCatalogue([path], []);
        return [];
      } catch (e) {
        return (e as Error).message.split('\n  - ').slice(1);
      }
    })();
    expect(problems).toEqual([
      'formats.json feeds[0].format must be one of ocpi-2.2.1-locations, datex2-3.7-afir',
      'formats.json feeds[1].tableUrl is only for datex2-3.7-afir feeds',
      'formats.json feeds[2].tableUrl must be an https URL',
      'formats.json feeds[3].tableRefreshSeconds must be a whole number no smaller than intervalSeconds',
      'formats.json feeds[4].tableUrl must be an https URL',
    ]);
  });

  it('sends a client name only in a header of its own, never a standard or credential header', () => {
    const framing = ['Expect', 'Transfer-Encoding', 'TE', 'Trailer', 'Upgrade', 'Keep-Alive'];
    const conditional = ['If-Modified-Since', 'If-Match', 'Range'];
    for (const header of [
      'User-Agent',
      'authorization',
      'Cookie',
      ...framing,
      ...conditional,
      'Bad Header',
      '',
      7,
    ]) {
      const path = write('header.json', { feeds: [entry({ clientNameHeader: header })] });
      expect(() => loadCatalogue([path], [])).toThrow(/clientNameHeader must be a header name of its own/);
    }
  });

  it('reads the catalogue files from FEEDS_FILES, and refuses the retired FEEDS_FILE rather than ignore it', () => {
    expect(loadConfig({ FEEDS_FILES: 'a.json, b.json' }).catalogues).toEqual(['a.json', 'b.json']);
    expect(() => loadConfig({ FEEDS_FILE: 'uk.json' })).toThrow(
      'FEEDS_FILE is no longer read; set FEEDS_FILES (comma-separated paths) instead',
    );
  });

  it('keeps feed IDs unique across catalogue files', () => {
    const uk = write('uk-a.json', { feeds: [entry()] });
    const again = write('uk-b.json', { feeds: [entry()] });
    expect(() => loadCatalogue([uk, again], [])).toThrow('uk-b.json feeds[0].id uk-1 is used twice');
  });

  it('never polls a paused feed, and refuses to be told to', () => {
    const path = write('paused.json', { feeds: [entry(), entry({ id: 'uk-2', paused: 'answered 403' })] });
    expect(loadCatalogue([path], []).map((f) => f.id)).toEqual(['uk-1']);
    expect(() => loadCatalogue([path], ['uk-2'])).toThrow(/uk-2, which is paused/);
    expect(() => loadCatalogue([write('blank.json', { feeds: [entry({ paused: ' ' })] })], [])).toThrow(
      /paused must say why/,
    );
  });

  it('selects the feeds named in FEEDS', () => {
    const path = write('two.json', { feeds: [entry(), entry({ id: 'uk-2' })] });
    expect(loadCatalogue([path], ['uk-2']).map((f) => f.id)).toEqual(['uk-2']);
  });

  it('refuses a bad catalogue at boot, listing every problem', () => {
    const path = write('bad.json', {
      feeds: [
        entry({
          id: 'UK 1',
          url: 'http://feed.example/locations',
          intervalSeconds: 5,
          pageDelayMs: -1,
          source: undefined,
        }),
        entry(),
        entry(),
      ],
    });
    expect(() => loadCatalogue([path], ['uk-9'])).toThrow(
      /lower-case[\s\S]*https URL[\s\S]*at least 60[\s\S]*milliseconds[\s\S]*cite[\s\S]*used twice[\s\S]*uk-9/,
    );
    // A missing or non-string ID is refused, not read as the feed "undefined"; so is an entry that isn't an object.
    const { id: _id, ...noId } = entry();
    expect(() => loadCatalogue([write('no-id.json', { feeds: [noId] })], [])).toThrow(
      /feeds\[0\]\.id must be/,
    );
    expect(() => loadCatalogue([write('num-id.json', { feeds: [entry({ id: 7 })] })], [])).toThrow(
      /feeds\[0\]\.id must be/,
    );
    expect(() => loadCatalogue([write('null.json', { feeds: [null, 'uk-1'] })], [])).toThrow(
      /feeds\[0\] must be an object[\s\S]*feeds\[1\] must be an object/,
    );
    expect(() => loadCatalogue([join(dir, 'missing.json')], [])).toThrow(/could not be read/);
    expect(() => loadCatalogue([write('empty.json', {})], [])).toThrow(/no "feeds" list/);
  });
});
