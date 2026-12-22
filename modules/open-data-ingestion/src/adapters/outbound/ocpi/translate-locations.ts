import { err, type Instant, ok, type Result } from '@csp/shared-kernel';
import {
  type AccessHours,
  type EvseDescription,
  type EvseReport,
  evseKeyOf,
  type PollContent,
  type RejectedRecord,
} from '../../../domain/feed-snapshot.ts';
import { toPublishedStatus } from '../../../domain/published-status.ts';

/**
 * The anti-corruption layer for OCPI 2.2.1 Locations (module 8). It reads one response page and
 * returns only what the domain needs. Nothing OCPI-shaped leaves this file.
 *
 * Feeds are untrusted input: every field is checked, strings are bounded, and a record that can't be
 * read is rejected with a reason rather than guessed at.
 */

const MAX_REF = 200;
const MAX_STATUS = 64;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const bounded = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);
const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})?$/i;

/**
 * OCPI timestamps are RFC 3339 in UTC, and a missing zone designator means UTC (OCPI 2.2.1 §16.2).
 * `Date.parse` would read a zoneless timestamp as local time, so the zone is added first.
 */
export const parseOcpiDateTime = (raw: unknown): Instant | 'Missing' | 'Unparseable' => {
  if (raw === undefined || raw === null || raw === '') return 'Missing';
  if (typeof raw !== 'string' || !RFC3339.test(raw)) return 'Unparseable';
  const iso = /(Z|[+-]\d{2}:\d{2})$/i.test(raw) ? raw : `${raw}Z`;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) || ms < 0 ? 'Unparseable' : (ms as Instant);
};

/** Rated power of one connector in kW: `max_electric_power` (W), else volts × amps (× 3 for three-phase). */
const connectorKw = (c: Record<string, unknown>): number | null => {
  const watts = num(c['max_electric_power']);
  if (watts !== null && watts > 0) return watts / 1000;
  const volts = num(c['max_voltage']);
  const amps = num(c['max_amperage']);
  if (volts === null || amps === null || volts === 0 || amps === 0) return null;
  // OCPI gives line-to-neutral voltage for AC_3_PHASE, so three phases carry three times the power.
  const phases = c['power_type'] === 'AC_3_PHASE' ? 3 : 1;
  return (volts * amps * phases) / 1000;
};

const evseMaxKw = (connectors: unknown): number | null => {
  if (!Array.isArray(connectors)) return null;
  let best: number | null = null;
  for (const c of connectors) {
    if (!isRecord(c)) continue;
    const kw = connectorKw(c);
    if (kw !== null && (best === null || kw > best)) best = kw;
  }
  return best === null ? null : Math.round(best * 10) / 10;
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Opening hours (OCPI `Hours`). Exceptional openings and closings are not modelled yet. */
export const accessHoursOf = (raw: unknown): AccessHours => {
  if (!isRecord(raw)) return { kind: 'NotPublished' };
  if (raw['twentyfourseven'] === true) return { kind: 'Always' };
  const regular = raw['regular_hours'];
  if (!Array.isArray(regular)) return { kind: 'NotPublished' };
  const periods = regular.flatMap((p) => {
    if (!isRecord(p)) return [];
    const weekday = p['weekday'];
    const begin = p['period_begin'];
    const end = p['period_end'];
    return typeof weekday === 'number' &&
      Number.isInteger(weekday) &&
      weekday >= 1 &&
      weekday <= 7 &&
      typeof begin === 'string' &&
      HHMM.test(begin) &&
      typeof end === 'string' &&
      (HHMM.test(end) || end === '24:00')
      ? [{ weekday, begin, end }]
      : [];
  });
  return periods.length === 0 ? { kind: 'NotPublished' } : { kind: 'Weekly', periods };
};

export type LocationsPage = PollContent;

/** Why a body is not a Locations page at all (as opposed to a page with some bad records). */
export type NotLocations = { readonly detail: string };

/**
 * Reads one page. The OCPI envelope is `{ data: [...], status_code: 1000, ... }`; some feeds send a
 * bare array or `data` without `status_code`. Those are read, and the difference is reported.
 */
export const translateLocationsPage = (body: unknown): Result<LocationsPage, NotLocations> => {
  let locations: unknown[];
  let nonStandardEnvelope: string | null = null;
  if (Array.isArray(body)) {
    locations = body;
    nonStandardEnvelope = 'bare array, no OCPI envelope';
  } else if (isRecord(body) && Array.isArray(body['data'])) {
    locations = body['data'];
    const code = body['status_code'];
    if (code === undefined) nonStandardEnvelope = 'data without status_code';
    else if (typeof code !== 'number' || code < 1000 || code > 1999)
      // Only a number or a string is shown; anything else is named by its type, never converted.
      return err({
        detail: `OCPI status_code ${typeof code === 'number' || typeof code === 'string' ? bounded(String(code), 20) : `of type ${code === null ? 'null' : typeof code}`}`,
      });
  } else if (isRecord(body) && typeof body['status_code'] === 'number' && body['status_code'] !== 1000) {
    return err({ detail: `OCPI status_code ${body['status_code']}` });
  } else {
    return err({ detail: 'no list of locations in the body' });
  }

  const reports: EvseReport[] = [];
  const rejected: RejectedRecord[] = [];
  locations.forEach((loc, li) => {
    if (!isRecord(loc)) {
      rejected.push({ ref: `#${li}`, reason: 'location is not an object' });
      return;
    }
    const locationId = text(loc['id']);
    if (locationId === null) {
      rejected.push({ ref: `#${li}`, reason: 'location has no id' });
      return;
    }
    const locRef = bounded(locationId, MAX_REF);
    // OCPI: a location with publish=false must not be shown to the public. Respect it.
    if (loc['publish'] === false) return;
    const evses = loc['evses'];
    if (evses === undefined || evses === null) return;
    if (!Array.isArray(evses)) {
      rejected.push({ ref: locRef, reason: 'evses is not a list' });
      return;
    }
    const accessHours = accessHoursOf(loc['opening_times']);
    evses.forEach((evse, ei) => {
      if (!isRecord(evse)) {
        rejected.push({ ref: `${locRef}/#${ei}`, reason: 'evse is not an object' });
        return;
      }
      const uid = text(evse['uid']);
      if (uid === null) {
        rejected.push({ ref: `${locRef}/#${ei}`, reason: 'evse has no uid' });
        return;
      }
      const ref = bounded(`${locationId}/${uid}`, MAX_REF);
      const status = text(evse['status']);
      if (status === null) {
        rejected.push({ ref, reason: 'evse has no status' });
        return;
      }
      if (status.length > MAX_STATUS) {
        rejected.push({ ref, reason: 'evse status is too long to be a status' });
        return;
      }
      const at = parseOcpiDateTime(evse['last_updated']);
      const description: EvseDescription = { maxPowerKw: evseMaxKw(evse['connectors']), accessHours };
      reports.push({
        evseKey: evseKeyOf(bounded(locationId, MAX_REF), bounded(uid, MAX_REF)),
        status: toPublishedStatus(status),
        reportedAt: typeof at === 'number' ? at : null,
        timestampProblem: typeof at === 'number' ? null : at,
        description,
      });
    });
  });
  return ok({ reports, rejected, nonStandardEnvelope });
};

/**
 * The `rel="next"` target of an RFC 8288 Link header, resolved against the page's URL: `ok(null)`
 * when there is no next page. A next link that isn't a URL is an error, not the end of the feed:
 * treating it as the end would make a cut-short read look complete, and EVSEs on the unread pages
 * would be recorded as vanished.
 */
export const nextLink = (header: string | null, pageUrl: string): Result<string | null, string> => {
  if (header === null) return ok(null);
  for (const part of header.split(/,(?=\s*<)/)) {
    const m = /^\s*<([^>]*)>(.*)$/.exec(part);
    if (!m) continue;
    const [, target, params] = m;
    if (target === undefined || params === undefined) continue;
    if (!/;\s*rel\s*=\s*"?([^";]*\s)?next(\s[^";]*)?"?\s*(;|$)/i.test(params)) continue;
    const url = URL.parse(target, pageUrl);
    return url === null ? err(`next link ${bounded(target, 100)} is not a URL`) : ok(url.toString());
  }
  return ok(null);
};
