import { unwrap } from '@csp/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  accessHoursOf,
  nextLink as nextLinkResult,
  parseOcpiDateTime,
  translateLocationsPage,
} from '../../src/adapters/outbound/ocpi/translate-locations.ts';

const nextLink = (header: string | null, pageUrl: string) => unwrap(nextLinkResult(header, pageUrl));

const connector = (fields: Record<string, unknown>) => ({ id: '1', standard: 'IEC_62196_T2', ...fields });
const location = (id: string, evses: unknown, extra: Record<string, unknown> = {}) => ({
  id,
  publish: true,
  opening_times: { twentyfourseven: true },
  evses,
  ...extra,
});
const evse = (uid: string, status: string, extra: Record<string, unknown> = {}) => ({
  uid,
  status,
  last_updated: '2026-12-22T18:26:53Z',
  connectors: [connector({ power_type: 'DC', max_electric_power: 50_000 })],
  ...extra,
});
const envelope = (data: unknown[]) => ({ data, status_code: 1000, status_message: 'Success' });

describe('OCPI Locations translation', () => {
  it('reads an OCPI envelope into EVSE reports keyed by location and EVSE uid', () => {
    const page = unwrap(translateLocationsPage(envelope([location('L1', [evse('E1', 'AVAILABLE')])])));
    expect(page).toEqual({
      reports: [
        {
          evseKey: 'L1/E1',
          status: { kind: 'Ocpi', status: 'Available' },
          reportedAt: Date.parse('2026-12-22T18:26:53Z'),
          timestampProblem: null,
          description: { maxPowerKw: 50, accessHours: { kind: 'Always' } },
        },
      ],
      rejected: [],
      nonStandardEnvelope: null,
    });
  });

  it('reads a bare array and data without status_code, and says what was different', () => {
    const data = [location('L1', [evse('E1', 'CHARGING')])];
    expect(unwrap(translateLocationsPage(data)).nonStandardEnvelope).toBe('bare array, no OCPI envelope');
    expect(unwrap(translateLocationsPage({ name: 'OK', data })).nonStandardEnvelope).toBe(
      'data without status_code',
    );
  });

  it('refuses an OCPI error envelope or a body with no locations', () => {
    expect(translateLocationsPage({ data: [], status_code: 2001 })).toEqual({
      ok: false,
      error: { detail: 'OCPI status_code 2001' },
    });
    expect(translateLocationsPage({ status_code: 3000, status_message: 'down' }).ok).toBe(false);
    expect(translateLocationsPage({ hello: 'world' }).ok).toBe(false);
    expect(translateLocationsPage('nope').ok).toBe(false);
  });

  it('skips locations marked publish=false', () => {
    const page = unwrap(
      translateLocationsPage(envelope([location('L1', [evse('E1', 'AVAILABLE')], { publish: false })])),
    );
    expect(page.reports).toEqual([]);
  });

  it('rejects what it cannot read, with a reason, and keeps the rest', () => {
    const page = unwrap(
      translateLocationsPage(
        envelope([
          'not a location',
          { evses: [] },
          location('L2', 'not a list'),
          location('L3', [
            7,
            { status: 'AVAILABLE' },
            { uid: 'E3' },
            evse('E4', 'X'.repeat(65)),
            evse('E5', 'AVAILABLE'),
          ]),
        ]),
      ),
    );
    expect(page.rejected).toEqual([
      { ref: '#0', reason: 'location is not an object' },
      { ref: '#1', reason: 'location has no id' },
      { ref: 'L2', reason: 'evses is not a list' },
      { ref: 'L3/#0', reason: 'evse is not an object' },
      { ref: 'L3/#1', reason: 'evse has no uid' },
      { ref: 'L3/E3', reason: 'evse has no status' },
      { ref: 'L3/E4', reason: 'evse status is too long to be a status' },
    ]);
    expect(page.reports.map((r) => r.evseKey)).toEqual(['L3/E5']);
  });

  it('bounds hostile identifiers', () => {
    const page = unwrap(
      translateLocationsPage(envelope([location('L'.repeat(5000), [evse('E1', 'AVAILABLE')])])),
    );
    expect(page.reports[0]?.evseKey.length).toBeLessThan(450);
  });

  it('rates an EVSE by its strongest connector, from watts or from volts × amps × phases', () => {
    const kw = (connectors: unknown[]) =>
      unwrap(translateLocationsPage(envelope([location('L', [evse('E', 'AVAILABLE', { connectors })])])))
        .reports[0]?.description.maxPowerKw;
    expect(kw([connector({ max_electric_power: 7000 }), connector({ max_electric_power: 150_000 })])).toBe(
      150,
    );
    expect(kw([connector({ power_type: 'AC_1_PHASE', max_voltage: 230, max_amperage: 22 })])).toBe(5.1);
    expect(
      kw([
        connector({ power_type: 'AC_3_PHASE', max_voltage: 230, max_amperage: 32, max_electric_power: null }),
      ]),
    ).toBe(22.1);
    expect(kw([connector({ power_type: 'DC' })])).toBeNull();
    expect(kw([])).toBeNull();
  });

  it('reads a timestamp without a zone designator as UTC, as OCPI specifies', () => {
    expect(parseOcpiDateTime('2026-12-22T18:26:53')).toBe(Date.parse('2026-12-22T18:26:53Z'));
    expect(parseOcpiDateTime('2026-05-20T13:40:48.658Z')).toBe(Date.parse('2026-05-20T13:40:48.658Z'));
    expect(parseOcpiDateTime('2026-12-22T19:26:53+01:00')).toBe(Date.parse('2026-12-22T18:26:53Z'));
    expect(parseOcpiDateTime(undefined)).toBe('Missing');
    expect(parseOcpiDateTime(null)).toBe('Missing');
    expect(parseOcpiDateTime('yesterday')).toBe('Unparseable');
    expect(parseOcpiDateTime('2026-12-22')).toBe('Unparseable');
    expect(parseOcpiDateTime(1766427413)).toBe('Unparseable');
  });

  it('reports a missing or unreadable EVSE timestamp as a problem, not a time', () => {
    const page = unwrap(
      translateLocationsPage(
        envelope([
          location('L', [
            evse('A', 'AVAILABLE', { last_updated: null }),
            evse('B', 'AVAILABLE', { last_updated: 'soon' }),
          ]),
        ]),
      ),
    );
    expect(page.reports.map((r) => [r.reportedAt, r.timestampProblem])).toEqual([
      [null, 'Missing'],
      [null, 'Unparseable'],
    ]);
  });

  it('reads opening hours', () => {
    expect(accessHoursOf({ twentyfourseven: true, regular_hours: [] })).toEqual({ kind: 'Always' });
    expect(accessHoursOf(null)).toEqual({ kind: 'NotPublished' });
    expect(accessHoursOf({ twentyfourseven: false, regular_hours: [] })).toEqual({ kind: 'NotPublished' });
    expect(
      accessHoursOf({
        twentyfourseven: false,
        regular_hours: [
          { weekday: 1, period_begin: '08:00', period_end: '18:00' },
          { weekday: 8, period_begin: '08:00', period_end: '18:00' },
          { weekday: 2, period_begin: '8am', period_end: '18:00' },
          { weekday: 7, period_begin: '00:00', period_end: '24:00' },
        ],
      }),
    ).toEqual({
      kind: 'Weekly',
      periods: [
        { weekday: 1, begin: '08:00', end: '18:00' },
        { weekday: 7, begin: '00:00', end: '24:00' },
      ],
    });
  });
});

describe('Link: rel="next"', () => {
  const page = 'https://feed.example/ocpi/locations?offset=0&limit=50';
  it('finds the next page and resolves it against the current one', () => {
    expect(nextLink('<https://feed.example/ocpi/locations?offset=50&limit=50>; rel="next"', page)).toBe(
      'https://feed.example/ocpi/locations?offset=50&limit=50',
    );
    expect(nextLink('</ocpi/locations?offset=50>; rel=next', page)).toBe(
      'https://feed.example/ocpi/locations?offset=50',
    );
    expect(nextLink('<https://a/1>; rel="prev", <https://a/3>; rel="next"', page)).toBe('https://a/3');
    expect(nextLink('<https://a/3>; rel="last next"', page)).toBe('https://a/3');
  });
  it('returns null when there is no next page', () => {
    expect(nextLink(null, page)).toBeNull();
    expect(nextLink('<https://a/1>; rel="prev"', page)).toBeNull();
    expect(nextLink('<https://a/1>; rel="nextpage"', page)).toBeNull();
    expect(nextLink('garbage', page)).toBeNull();
  });
  it('a next link that is not a URL is an error, never the end of the feed', () => {
    const got = nextLinkResult('<http://[>; rel="next"', page);
    expect(got).toEqual({ ok: false, error: 'next link http://[ is not a URL' });
  });
});

describe('an envelope that lies about itself', () => {
  it('names a status_code that is neither number nor string by its type, without converting it', () => {
    expect(translateLocationsPage({ data: [], status_code: { toString: null } })).toEqual({
      ok: false,
      error: { detail: 'OCPI status_code of type object' },
    });
    expect(translateLocationsPage({ data: [], status_code: null })).toEqual({
      ok: false,
      error: { detail: 'OCPI status_code of type null' },
    });
    expect(translateLocationsPage({ data: [], status_code: '2001' })).toEqual({
      ok: false,
      error: { detail: 'OCPI status_code 2001' },
    });
  });

  it('keeps EVSEs apart when their IDs contain a slash', () => {
    const got = unwrap(
      translateLocationsPage({
        status_code: 1000,
        data: [
          { id: 'A/B', evses: [{ uid: 'C', status: 'AVAILABLE' }] },
          { id: 'A', evses: [{ uid: 'B/C', status: 'CHARGING' }] },
        ],
      }),
    );
    expect(got.reports.map((r) => r.evseKey)).toEqual(['A%2FB/C', 'A/B%2FC']);
  });
});
