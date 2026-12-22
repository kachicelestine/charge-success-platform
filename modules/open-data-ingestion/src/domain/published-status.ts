/**
 * The status an operator publishes for one EVSE in its open data. The vocabulary is OCPI 2.2.1's
 * EVSE `Status` enum, which the UK Public Charge Point Regulations 2023 make the data standard.
 *
 * EU AFIR feeds publish DATEX II, whose `RefillPointStatusEnum` has the same nine values in camel
 * case and five more with no OCPI counterpart (`faulted`, `occupied`, `outOfStock`, `unavailable`
 * and `extendedG`); its anti-corruption layer maps the nine one to one and keeps the rest raw.
 *
 * Feeds don't always keep to it: one UK feed publishes `WORKING` and `FAULTED`. Such values are
 * kept as `Unrecognised` with the raw text, never guessed into a standard status, so the data-quality
 * report can show them and a later, versioned mapping can decide what they mean.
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

export type PublishedStatus =
  | { readonly kind: 'Ocpi'; readonly status: OcpiStatus }
  | { readonly kind: 'Unrecognised'; readonly raw: string };

const OCPI: Readonly<Record<string, OcpiStatus>> = {
  AVAILABLE: 'Available',
  BLOCKED: 'Blocked',
  CHARGING: 'Charging',
  INOPERATIVE: 'Inoperative',
  OUTOFORDER: 'OutOfOrder',
  PLANNED: 'Planned',
  REMOVED: 'Removed',
  RESERVED: 'Reserved',
  UNKNOWN: 'Unknown',
};

/** From OCPI's spelling, exactly. `Available` or `OUT_OF_ORDER` are not OCPI and stay unrecognised. */
export const toPublishedStatus = (raw: string): PublishedStatus => {
  const status = Object.hasOwn(OCPI, raw) ? OCPI[raw] : undefined;
  return status ? { kind: 'Ocpi', status } : { kind: 'Unrecognised', raw };
};

export const samePublishedStatus = (a: PublishedStatus, b: PublishedStatus): boolean =>
  a.kind === 'Ocpi'
    ? b.kind === 'Ocpi' && a.status === b.status
    : b.kind === 'Unrecognised' && a.raw === b.raw;

export const describeStatus = (s: PublishedStatus): string => (s.kind === 'Ocpi' ? s.status : `?${s.raw}`);
