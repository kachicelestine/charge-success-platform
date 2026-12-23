import { err, type Instant, ok, type Result } from '@csp/shared-kernel';
import {
  type AccessHours,
  type EvseDescription,
  type EvseReport,
  evseKeyOf,
  type PollContent,
  type RejectedRecord,
} from '../../../domain/feed-snapshot.ts';
import type { OcpiStatus, PublishedStatus } from '../../../domain/published-status.ts';
import { bounded, isRecord, num, text } from '../untrusted-json.ts';

/**
 * The anti-corruption layer for DATEX II 3.7, profile "AFIR Energy Infrastructure", JSON encoding:
 * the format EU national access points publish recharging data in under AFIR (Regulation (EU)
 * 2023/1804, Art. 20) and Implementing Regulation (EU) 2025/655. Nothing DATEX-shaped leaves this
 * file.
 *
 * A feed publishes two documents. The status publication (dynamic) says each charging point's
 * status; the table publication (static) describes the sites, stations and charging points. A
 * charging point is known by its site and its own `idG`, and the two documents are joined on that.
 *
 * Feeds are untrusted input: every field is checked, strings are bounded, and a record that can't be
 * read is rejected with a reason rather than guessed at.
 */

const MAX_REF = 200;
const MAX_STATUS = 64;
const PROFILE = 'AFIR Energy Infrastructure';
const VERSION = '3.7';
const STATUS_PUBLICATION = 'aegiEnergyInfrastructureStatusPublication';
const TABLE_PUBLICATION = 'aegiEnergyInfrastructureTablePublication';

/**
 * DATEX II `RefillPointStatusEnum` has OCPI's nine EVSE statuses, spelt in camel case, and five
 * values OCPI has no word for. Only the nine map; the rest stay unrecognised, with their raw text.
 */
const DATEX_STATUS: Readonly<Record<string, OcpiStatus>> = {
  available: 'Available',
  blocked: 'Blocked',
  charging: 'Charging',
  inoperative: 'Inoperative',
  outOfOrder: 'OutOfOrder',
  planned: 'Planned',
  removed: 'Removed',
  reserved: 'Reserved',
  unknown: 'Unknown',
};

/**
 * A DATEX II status (`{ value, extendedValueG? }`) in the domain's vocabulary. An `extendedG` value
 * keeps the publisher's own word: `extendedG:<extendedValueG>`. Null when there is no value.
 */
export const datexStatusOf = (raw: unknown): PublishedStatus | null => {
  if (!isRecord(raw)) return null;
  const value = text(raw['value']);
  if (value === null) return null;
  const standard = Object.hasOwn(DATEX_STATUS, value) ? DATEX_STATUS[value] : undefined;
  if (standard) return { kind: 'Ocpi', status: standard };
  const extended = value === 'extendedG' ? text(raw['extendedValueG']) : null;
  return { kind: 'Unrecognised', raw: extended === null ? value : `extendedG:${extended}` };
};

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/i;

/**
 * DATEX II times are `xs:dateTime`, where the zone is optional. A time without one is local to
 * somewhere unstated, so it can't be placed on a timeline: it counts as unparseable, never as UTC.
 */
export const parseDatexDateTime = (raw: unknown): Instant | 'Missing' | 'Unparseable' => {
  if (raw === undefined || raw === null || raw === '') return 'Missing';
  if (typeof raw !== 'string' || !DATE_TIME.test(raw)) return 'Unparseable';
  const ms = Date.parse(raw);
  return Number.isNaN(ms) || ms < 0 ? 'Unparseable' : (ms as Instant);
};

/**
 * Opening hours (DATEX II `OperatingHoursG`). Only `afacOpenAllHours` is read. A specification or a
 * reference to one is not modelled yet and reads as not published (the access point read for ADR
 * 0017 publishes no other form).
 */
export const datexAccessHoursOf = (raw: unknown): AccessHours =>
  isRecord(raw) && isRecord(raw['afacOpenAllHours']) ? { kind: 'Always' } : { kind: 'NotPublished' };

/** Rated power of a charging point in kW: its best connector's `maxPowerAtSocket`, else its `availableChargingPower` (both W). */
const pointMaxKw = (point: Record<string, unknown>): number | null => {
  const best = (watts: readonly unknown[]): number | null => {
    let top: number | null = null;
    for (const w of watts) {
      const n = num(w);
      if (n !== null && n > 0 && (top === null || n > top)) top = n;
    }
    return top;
  };
  const connectors = Array.isArray(point['connector']) ? point['connector'] : [];
  const watts =
    best(connectors.map((c) => (isRecord(c) ? c['maxPowerAtSocket'] : undefined))) ??
    best(Array.isArray(point['availableChargingPower']) ? point['availableChargingPower'] : []);
  return watts === null ? null : Math.round(watts / 100) / 10;
};

/** Why a body is not the publication expected at all (as opposed to one with some bad records). */
export type NotAfir = { readonly detail: string };

type Envelope = {
  readonly publications: readonly Record<string, unknown>[];
  readonly nonStandard: string | null;
  /** The publisher marked the payload incomplete. */
  readonly incomplete: boolean;
};

/**
 * The DATEX II message container: `{ messageContainer: { payload: [...], exchangeInformation } }`.
 * A payload of another version or profile is still read, and the difference is reported.
 */
const readEnvelope = (body: unknown, publicationKey: string, name: string): Result<Envelope, NotAfir> => {
  const container = isRecord(body) ? body['messageContainer'] : undefined;
  const payload = isRecord(container) ? container['payload'] : undefined;
  if (!isRecord(container) || !Array.isArray(payload))
    return err({ detail: 'no DATEX II messageContainer with a payload' });
  const publications: Record<string, unknown>[] = [];
  const notes = new Set<string>();
  for (const item of payload) {
    if (!isRecord(item)) continue;
    const publication = item[publicationKey];
    if (!isRecord(publication)) continue;
    publications.push(publication);
    const version = item['versionG'];
    const profile = item['profileNameG'];
    if (version !== VERSION)
      notes.add(`versionG ${typeof version === 'string' ? bounded(version, 20) : 'missing'}`);
    if (profile !== PROFILE)
      notes.add(`profileNameG ${typeof profile === 'string' ? bounded(profile, 60) : 'missing'}`);
  }
  if (publications.length === 0) return err({ detail: `no ${name} in the DATEX II payload` });
  const exchange = container['exchangeInformation'];
  const dynamic = isRecord(exchange) ? exchange['dynamicInformation'] : undefined;
  // DATEX II spells it `completedPaylod`; the corrected spelling is read too, in case it is fixed.
  const completed = isRecord(dynamic)
    ? (dynamic['completedPaylod'] ?? dynamic['completedPayload'])
    : undefined;
  return ok({
    publications,
    nonStandard: notes.size === 0 ? null : [...notes].join('; '),
    incomplete: completed === false,
  });
};

/**
 * A publication's top-level list, which the whole document hangs off. A malformed one makes the body
 * not the publication expected, never an empty one: an empty table would replace a good table.
 * DATEX II 3.7 requires a table publication to list at least one table; the status list is optional.
 */
const topList = (
  publication: Record<string, unknown>,
  key: string,
  required: boolean,
): readonly unknown[] | null => {
  const v = publication[key];
  if (v === undefined || v === null) return required ? null : [];
  return Array.isArray(v) && (!required || v.length > 0) ? v : null;
};

/** A list field: absent reads as empty; anything else that isn't a list is a rejected record. */
const listAt = (
  owner: Record<string, unknown>,
  key: string,
  ref: string,
  reject: (ref: string, reason: string) => void,
): readonly unknown[] => {
  const v = owner[key];
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v;
  reject(ref, `${key} is not a list`);
  return [];
};

const idOf = (v: unknown): string | null => (isRecord(v) ? text(v['idG']) : null);

export type AfirStatuses = {
  readonly points: readonly Omit<EvseReport, 'description'>[];
  readonly rejected: readonly RejectedRecord[];
  readonly nonStandardEnvelope: string | null;
  readonly incomplete: boolean;
};

/** Reads an `EnergyInfrastructureStatusPublication`: every electric charging point's status. */
export const readStatusPublication = (body: unknown): Result<AfirStatuses, NotAfir> => {
  const envelope = readEnvelope(body, STATUS_PUBLICATION, 'EnergyInfrastructureStatusPublication');
  if (!envelope.ok) return envelope;
  const points: Omit<EvseReport, 'description'>[] = [];
  const rejected: RejectedRecord[] = [];
  const reject = (ref: string, reason: string): void => {
    rejected.push({ ref, reason });
  };
  for (const publication of envelope.value.publications) {
    const sites = topList(publication, 'energyInfrastructureSiteStatus', false);
    if (sites === null) return err({ detail: 'energyInfrastructureSiteStatus is not a list' });
    for (const [si, site] of sites.entries()) {
      if (!isRecord(site)) {
        reject(`#${si}`, 'site status is not an object');
        continue;
      }
      const siteId = idOf(site['reference']);
      if (siteId === null) {
        reject(`#${si}`, 'site status has no reference');
        continue;
      }
      const siteRef = bounded(siteId, MAX_REF);
      for (const [ti, station] of listAt(
        site,
        'energyInfrastructureStationStatus',
        siteRef,
        reject,
      ).entries()) {
        const stationRef = `${siteRef}/#${ti}`;
        if (!isRecord(station)) {
          reject(stationRef, 'station status is not an object');
          continue;
        }
        for (const [pi, refill] of listAt(station, 'refillPointStatus', stationRef, reject).entries()) {
          const at = `${stationRef}/#${pi}`;
          if (!isRecord(refill)) {
            reject(at, 'refill point status is not an object');
            continue;
          }
          const point = refill['aegiElectricChargingPointStatus'];
          // A refill point for another energy (hydrogen, gas) is not a charge point: not ours to read.
          if (point === undefined && refill['aegiRefillPointStatus'] !== undefined) continue;
          if (!isRecord(point)) {
            reject(at, 'refill point status is not a charging point status');
            continue;
          }
          const pointId = idOf(point['reference']);
          if (pointId === null) {
            reject(at, 'charging point status has no reference');
            continue;
          }
          const ref = bounded(`${siteId}/${pointId}`, MAX_REF);
          const status = datexStatusOf(point['status']);
          if (status === null) {
            reject(ref, 'charging point has no status');
            continue;
          }
          if (status.kind === 'Unrecognised' && status.raw.length > MAX_STATUS) {
            reject(ref, 'charging point status is too long to be a status');
            continue;
          }
          const reported = parseDatexDateTime(point['lastUpdated']);
          points.push({
            evseKey: evseKeyOf(siteRef, bounded(pointId, MAX_REF)),
            status,
            reportedAt: typeof reported === 'number' ? reported : null,
            timestampProblem: typeof reported === 'number' ? null : reported,
          });
        }
      }
    }
  }
  return ok({
    points,
    rejected,
    nonStandardEnvelope: envelope.value.nonStandard,
    incomplete: envelope.value.incomplete,
  });
};

export type AfirTable = {
  /** Keyed by EVSE key (site and charging point), as the status publication's points are. */
  readonly descriptions: ReadonlyMap<string, EvseDescription>;
  readonly rejected: readonly RejectedRecord[];
  readonly nonStandardEnvelope: string | null;
  readonly incomplete: boolean;
};

/**
 * Reads an `EnergyInfrastructureTablePublication`: each electric charging point's rated power and
 * opening hours. Hours set on a charging point win over its station's, and a station's over its
 * site's. Rejected records are named `table:<ref>`, apart from the status publication's.
 */
export const readTablePublication = (body: unknown): Result<AfirTable, NotAfir> => {
  const envelope = readEnvelope(body, TABLE_PUBLICATION, 'EnergyInfrastructureTablePublication');
  if (!envelope.ok) return envelope;
  const descriptions = new Map<string, EvseDescription>();
  const rejected: RejectedRecord[] = [];
  const reject = (ref: string, reason: string): void => {
    rejected.push({ ref: `table:${ref}`, reason });
  };
  for (const publication of envelope.value.publications) {
    const tables = topList(publication, 'energyInfrastructureTable', true);
    if (tables === null) return err({ detail: 'energyInfrastructureTable does not list at least one table' });
    for (const [ti, table] of tables.entries()) {
      if (!isRecord(table)) {
        reject(`#${ti}`, 'table is not an object');
        continue;
      }
      for (const [si, site] of listAt(table, 'energyInfrastructureSite', `#${ti}`, reject).entries()) {
        if (!isRecord(site)) {
          reject(`#${ti}/#${si}`, 'site is not an object');
          continue;
        }
        const siteId = text(site['idG']);
        if (siteId === null) {
          reject(`#${ti}/#${si}`, 'site has no idG');
          continue;
        }
        const siteRef = bounded(siteId, MAX_REF);
        for (const [ni, station] of listAt(site, 'energyInfrastructureStation', siteRef, reject).entries()) {
          const stationRef = `${siteRef}/#${ni}`;
          if (!isRecord(station)) {
            reject(stationRef, 'station is not an object');
            continue;
          }
          const stationHours = station['operatingHours'] ?? site['operatingHours'];
          for (const [pi, refill] of listAt(station, 'refillPoint', stationRef, reject).entries()) {
            const at = `${stationRef}/#${pi}`;
            if (!isRecord(refill)) {
              reject(at, 'refill point is not an object');
              continue;
            }
            const point = refill['aegiElectricChargingPoint'];
            if (point === undefined && refill['aegiRefillPoint'] !== undefined) continue;
            if (!isRecord(point)) {
              reject(at, 'refill point is not a charging point');
              continue;
            }
            const pointId = text(point['idG']);
            if (pointId === null) {
              reject(at, 'charging point has no idG');
              continue;
            }
            const key = evseKeyOf(siteRef, bounded(pointId, MAX_REF));
            // A repeated charging point keeps its first description; the status side reports the repeat.
            if (descriptions.has(key)) continue;
            descriptions.set(key, {
              maxPowerKw: pointMaxKw(point),
              accessHours: datexAccessHoursOf(point['operatingHours'] ?? stationHours),
            });
          }
        }
      }
    }
  }
  return ok({
    descriptions,
    rejected,
    nonStandardEnvelope: envelope.value.nonStandard,
    incomplete: envelope.value.incomplete,
  });
};

/** What a charging point the table doesn't describe (or no table at all) is described as. */
const UNDESCRIBED: EvseDescription = { maxPowerKw: null, accessHours: { kind: 'NotPublished' } };

/**
 * One poll's content: every status, described from the table where it has the charging point.
 * Statuses decide what exists; a charging point only the table lists is not reported.
 */
export const joinAfir = (statuses: AfirStatuses, table: AfirTable | null): PollContent => {
  const notes = [
    statuses.nonStandardEnvelope === null ? null : `status publication: ${statuses.nonStandardEnvelope}`,
    table === null || table.nonStandardEnvelope === null
      ? null
      : `table publication: ${table.nonStandardEnvelope}`,
  ].filter((n) => n !== null);
  return {
    reports: statuses.points.map((p) => ({
      ...p,
      description: table?.descriptions.get(p.evseKey) ?? UNDESCRIBED,
    })),
    rejected: [...statuses.rejected, ...(table?.rejected ?? [])],
    nonStandardEnvelope: notes.length === 0 ? null : notes.join('; '),
  };
};
