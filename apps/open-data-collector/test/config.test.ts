import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  url: 'https://feed.example/locations',
  intervalSeconds: 300,
  source: 'https://feed.example/open-data',
  ...over,
});

describe('feed catalogue', () => {
  it('the committed UK catalogue is valid, uses neutral IDs and https, and polls no faster than every 5 minutes', () => {
    const feeds = loadCatalogue(loadConfig({}).catalogue, []);
    // uk-3 turned the collector away twice and is paused.
    expect(feeds.map((f) => f.id)).toEqual(['uk-1', 'uk-2', 'uk-4']);
    for (const f of feeds) {
      expect(f.url.startsWith('https://')).toBe(true);
      expect(f.intervalSeconds).toBeGreaterThanOrEqual(300);
    }
  });

  it('never polls a paused feed, and refuses to be told to', () => {
    const path = write('paused.json', { feeds: [entry(), entry({ id: 'uk-2', paused: 'answered 403' })] });
    expect(loadCatalogue(path, []).map((f) => f.id)).toEqual(['uk-1']);
    expect(() => loadCatalogue(path, ['uk-2'])).toThrow(/uk-2, which is paused/);
    expect(() => loadCatalogue(write('blank.json', { feeds: [entry({ paused: ' ' })] }), [])).toThrow(
      /paused must say why/,
    );
  });

  it('selects the feeds named in FEEDS', () => {
    const path = write('two.json', { feeds: [entry(), entry({ id: 'uk-2' })] });
    expect(loadCatalogue(path, ['uk-2']).map((f) => f.id)).toEqual(['uk-2']);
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
    expect(() => loadCatalogue(path, ['uk-9'])).toThrow(
      /lower-case[\s\S]*https URL[\s\S]*at least 60[\s\S]*milliseconds[\s\S]*cite[\s\S]*used twice[\s\S]*uk-9/,
    );
    // A missing or non-string ID is refused, not read as the feed "undefined"; so is an entry that isn't an object.
    const { id: _id, ...noId } = entry();
    expect(() => loadCatalogue(write('no-id.json', { feeds: [noId] }), [])).toThrow(/feeds\[0\]\.id must be/);
    expect(() => loadCatalogue(write('num-id.json', { feeds: [entry({ id: 7 })] }), [])).toThrow(
      /feeds\[0\]\.id must be/,
    );
    expect(() => loadCatalogue(write('null.json', { feeds: [null, 'uk-1'] }), [])).toThrow(
      /feeds\[0\] must be an object[\s\S]*feeds\[1\] must be an object/,
    );
    expect(() => loadCatalogue(join(dir, 'missing.json'), [])).toThrow(/could not be read/);
    expect(() => loadCatalogue(write('empty.json', {}), [])).toThrow(/no "feeds" list/);
  });
});
