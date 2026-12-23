/**
 * What an open-data feed publishes about one EVSE, in charger-health's own model. The words are
 * OCPI 2.2.1's nine EVSE statuses, into which open-data-ingestion's anti-corruption layers have
 * already translated OCPI and DATEX II. A value outside them stays *unrecognised* with its raw text:
 * which statuses count as working is a rule pack's decision (compliance), never this context's.
 */
export type OcpiStatus =
  | 'Available'
  | 'Blocked'
  | 'Charging'
  | 'Inoperative'
  | 'OutOfOrder'
  | 'Planned'
  | 'Removed'
  | 'Reserved'
  | 'Unknown';

export const OCPI_STATUSES: readonly OcpiStatus[] = [
  'Available',
  'Blocked',
  'Charging',
  'Inoperative',
  'OutOfOrder',
  'Planned',
  'Removed',
  'Reserved',
  'Unknown',
];

export type PublishedStatus =
  | { readonly kind: 'Ocpi'; readonly status: OcpiStatus }
  | { readonly kind: 'Unrecognised'; readonly raw: string };

/** Opening hours as the feed publishes them, in the site's local time. */
export type AccessHours =
  | { readonly kind: 'Always' }
  | {
      readonly kind: 'Weekly';
      readonly periods: readonly { readonly weekday: number; readonly begin: string; readonly end: string }[];
    }
  | { readonly kind: 'NotPublished' };

/** The reference data a rule pack needs: the EVSE's rated power and when it is open. */
export type EvseDescription = { readonly maxPowerKw: number | null; readonly accessHours: AccessHours };

export const samePublishedStatus = (a: PublishedStatus, b: PublishedStatus): boolean =>
  a.kind === 'Ocpi'
    ? b.kind === 'Ocpi' && a.status === b.status
    : b.kind === 'Unrecognised' && a.raw === b.raw;

/** `Available`, or `?WORKING` for an unrecognised value: one label per distinct status. */
export const statusLabel = (s: PublishedStatus): string => (s.kind === 'Ocpi' ? s.status : `?${s.raw}`);

const canonicalHours = (h: AccessHours): string =>
  h.kind === 'Weekly'
    ? JSON.stringify(
        [...h.periods]
          .sort(
            (a, b) => a.weekday - b.weekday || a.begin.localeCompare(b.begin) || a.end.localeCompare(b.end),
          )
          .map((p) => [p.weekday, p.begin, p.end]),
      )
    : h.kind;

export const sameDescription = (a: EvseDescription | null, b: EvseDescription | null): boolean =>
  a === null || b === null
    ? a === b
    : a.maxPowerKw === b.maxPowerKw && canonicalHours(a.accessHours) === canonicalHours(b.accessHours);
