import { unwrap } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  datexStatusOf,
  joinAfir,
  parseDatexDateTime,
  readStatusPublication,
  readTablePublication,
} from '../../src/adapters/outbound/datex/translate-afir.ts';
import {
  ALL_HOURS,
  chargingPoint,
  container,
  site,
  siteStatus,
  statusDoc,
  tableDoc,
} from '../datex-builders.ts';

const read = (statuses: unknown, table: unknown | null = null) =>
  joinAfir(
    unwrap(readStatusPublication(statuses)),
    table === null ? null : unwrap(readTablePublication(table)),
  );

describe('DATEX II AFIR translation', () => {
  it('joins the status and table publications into reports keyed by site and charging point', () => {
    const content = read(
      statusDoc([
        siteStatus('XX*AAA*S1', [
          { id: 'XX*AAA*E1', value: 'available', lastUpdated: '2026-12-22T23:30:00Z' },
        ]),
      ]),
      tableDoc([
        site('XX*AAA*S1', [chargingPoint('XX*AAA*E1', [150_000, 350_000])], { operatingHours: ALL_HOURS }),
      ]),
    );
    expect(content).toEqual({
      reports: [
        {
          evseKey: 'XX*AAA*S1/XX*AAA*E1',
          status: { kind: 'Ocpi', status: 'Available' },
          reportedAt: Date.parse('2026-12-22T23:30:00Z'),
          timestampProblem: null,
          description: { maxPowerKw: 350, accessHours: { kind: 'Always' } },
        },
      ],
      rejected: [],
      nonStandardEnvelope: null,
    });
  });

  it("maps DATEX II's nine OCPI statuses one to one and keeps its other five raw", () => {
    const nine = {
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
    for (const [value, status] of Object.entries(nine))
      expect(datexStatusOf({ value })).toEqual({ kind: 'Ocpi', status });
    expect(new Set(Object.values(nine)).size).toBe(9);
    for (const value of ['faulted', 'occupied', 'outOfStock', 'unavailable'])
      expect(datexStatusOf({ value })).toEqual({ kind: 'Unrecognised', raw: value });
    expect(datexStatusOf({ value: 'extendedG', extendedValueG: 'maintenance' })).toEqual({
      kind: 'Unrecognised',
      raw: 'extendedG:maintenance',
    });
    expect(datexStatusOf({ value: 'extendedG' })).toEqual({ kind: 'Unrecognised', raw: 'extendedG' });
    expect(datexStatusOf(null)).toBeNull();
    expect(datexStatusOf({ value: '' })).toBeNull();
  });

  it('never reads another spelling as standard: OCPI words in a DATEX II feed stay unrecognised', async () => {
    const nine = new Set([
      'available',
      'blocked',
      'charging',
      'inoperative',
      'outOfOrder',
      'planned',
      'removed',
      'reserved',
      'unknown',
    ]);
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ minLength: 1 }),
          fc.constantFrom('AVAILABLE', 'OUTOFORDER', 'Available', 'constructor'),
        ),
        (value) => {
          fc.pre(!nine.has(value) && value !== 'extendedG');
          expect(datexStatusOf({ value })).toEqual({ kind: 'Unrecognised', raw: value });
        },
      ),
    );
  });

  it('reads a charging point timestamp with its zone; a missing one is missing, a zoneless one unparseable', () => {
    expect(parseDatexDateTime('2026-12-22T23:30:00.123+02:00')).toBe(Date.parse('2026-12-22T21:30:00.123Z'));
    expect(parseDatexDateTime(undefined)).toBe('Missing');
    expect(parseDatexDateTime('')).toBe('Missing');
    expect(parseDatexDateTime('2026-12-22T23:30:00')).toBe('Unparseable');
    expect(parseDatexDateTime('yesterday')).toBe('Unparseable');
    expect(parseDatexDateTime(1_766_446_200_000)).toBe('Unparseable');
    const content = read(
      statusDoc([
        siteStatus('S', [
          { id: 'E1', value: 'charging' },
          { id: 'E2', value: 'charging', lastUpdated: '2026-12-22T23:30:00' },
        ]),
      ]),
    );
    expect(content.reports.map((r) => [r.reportedAt, r.timestampProblem])).toEqual([
      [null, 'Missing'],
      [null, 'Unparseable'],
    ]);
  });

  it("describes a charging point from the table, or as not published when the table doesn't have it", () => {
    const statuses = statusDoc([
      siteStatus('S1', [
        { id: 'E1', value: 'available' },
        { id: 'E2', value: 'available' },
      ]),
    ]);
    const table = tableDoc([site('S1', [chargingPoint('E1', [50_000]), chargingPoint('E9', [50_000])])]);
    const undescribed = { maxPowerKw: null, accessHours: { kind: 'NotPublished' } };
    expect(read(statuses, table).reports.map((r) => [r.evseKey, r.description])).toEqual([
      ['S1/E1', { maxPowerKw: 50, accessHours: { kind: 'NotPublished' } }],
      ['S1/E2', undescribed],
    ]);
    // Without any table, every charging point is still reported, undescribed.
    expect(read(statuses).reports.map((r) => r.description)).toEqual([undescribed, undescribed]);
  });

  it('joins on site and charging point together, so one id under two sites never borrows a description', () => {
    const statuses = statusDoc([
      siteStatus('S1', [{ id: 'E1', value: 'available' }]),
      siteStatus('S2', [{ id: 'E1', value: 'available' }]),
    ]);
    const table = tableDoc([site('S2', [chargingPoint('E1', [300_000])])]);
    expect(read(statuses, table).reports.map((r) => [r.evseKey, r.description.maxPowerKw])).toEqual([
      ['S1/E1', null],
      ['S2/E1', 300],
    ]);
  });

  it('rates a charging point by its best connector, else its available power, in kW to one decimal', () => {
    const table = unwrap(
      readTablePublication(
        tableDoc([
          site('S', [
            chargingPoint('E1', [22_080, 7_400]),
            chargingPoint('E2', [], { availableChargingPower: [43_500] }),
            chargingPoint('E3', [], { availableChargingPower: [] }),
            chargingPoint('E4', [-5, Number.NaN]),
          ]),
        ]),
      ),
    );
    expect([...table.descriptions.values()].map((d) => d.maxPowerKw)).toEqual([22.1, 43.5, null, null]);
  });

  it('takes opening hours from the charging point, else its station, else its site', () => {
    const table = unwrap(
      readTablePublication(
        tableDoc([
          site('S1', [chargingPoint('E1', [50_000])], { operatingHours: ALL_HOURS }),
          site(
            'S2',
            [chargingPoint('E1', [50_000])],
            { operatingHours: ALL_HOURS },
            { operatingHours: { afacUnknownOperatingHours: {} } },
          ),
          site(
            'S3',
            [chargingPoint('E1', [50_000], { operatingHours: ALL_HOURS })],
            {},
            { operatingHours: { afacUnknownOperatingHours: {} } },
          ),
          site('S4', [chargingPoint('E1', [50_000])], {
            operatingHours: { afacOperatingHoursSpecification: { idG: 'H' } },
          }),
        ]),
      ),
    );
    expect([...table.descriptions.entries()].map(([k, d]) => [k, d.accessHours.kind])).toEqual([
      ['S1/E1', 'Always'],
      ['S2/E1', 'NotPublished'],
      ['S3/E1', 'Always'],
      ['S4/E1', 'NotPublished'],
    ]);
  });

  it('refuses a body that is not the expected DATEX II publication', () => {
    expect(readStatusPublication({ data: [] })).toEqual({
      ok: false,
      error: { detail: 'no DATEX II messageContainer with a payload' },
    });
    expect(readStatusPublication(tableDoc([]))).toEqual({
      ok: false,
      error: { detail: 'no EnergyInfrastructureStatusPublication in the DATEX II payload' },
    });
    expect(readTablePublication(statusDoc([]))).toEqual({
      ok: false,
      error: { detail: 'no EnergyInfrastructureTablePublication in the DATEX II payload' },
    });
  });

  it('refuses a publication whose top-level list is malformed, rather than read it as empty', () => {
    const tables = (list: unknown) =>
      readTablePublication(
        container('aegiEnergyInfrastructureTablePublication', {
          lang: 'en',
          energyInfrastructureTable: list,
        }),
      );
    // DATEX II 3.7 requires at least one table: an empty table would replace a good one.
    for (const list of [undefined, null, [], {}, 'tables'])
      expect(tables(list)).toEqual({
        ok: false,
        error: { detail: 'energyInfrastructureTable does not list at least one table' },
      });
    const sites = (list: unknown) =>
      readStatusPublication(
        container('aegiEnergyInfrastructureStatusPublication', {
          lang: 'en',
          energyInfrastructureSiteStatus: list,
        }),
      );
    for (const list of [{}, 'sites'])
      expect(sites(list)).toEqual({
        ok: false,
        error: { detail: 'energyInfrastructureSiteStatus is not a list' },
      });
    // The status list is optional: absent or empty is a publication with no statuses.
    expect(unwrap(sites(undefined)).points).toEqual([]);
    expect(unwrap(sites([])).points).toEqual([]);
  });

  it('reads another version or profile but says so, and notices a payload the publisher marked incomplete', () => {
    const other = unwrap(
      readStatusPublication(statusDoc([], { versionG: '3.6', profileNameG: 'Something Else' })),
    );
    expect(other.nonStandardEnvelope).toBe('versionG 3.6; profileNameG Something Else');
    expect(other.incomplete).toBe(false);
    expect(unwrap(readStatusPublication(statusDoc([], {}, false))).incomplete).toBe(true);
    const missing = statusDoc([]);
    delete (missing.messageContainer.payload[0] as Record<string, unknown>)['versionG'];
    expect(unwrap(readStatusPublication(missing)).nonStandardEnvelope).toBe('versionG missing');
    const content = joinAfir(other, unwrap(readTablePublication(tableDoc([], { versionG: '3.5' }))));
    expect(content.nonStandardEnvelope).toBe(
      'status publication: versionG 3.6; profileNameG Something Else; table publication: versionG 3.5',
    );
  });

  it('rejects records it cannot read, with a reason, and keeps reading the rest', () => {
    const statuses = statusDoc([
      'not a site',
      { energyInfrastructureStationStatus: [] },
      { reference: { idG: 'S1' }, energyInfrastructureStationStatus: 'nope' },
      siteStatus('S2', [{ id: 'E1' }, { id: 'E2', value: 'x'.repeat(65) }, { id: 'E3', value: 'available' }]),
      {
        reference: { idG: 'S3' },
        energyInfrastructureStationStatus: [
          {
            refillPointStatus: [
              { aegiRefillPointStatus: { reference: { idG: 'H1' }, status: { value: 'available' } } },
              { aegiElectricChargingPointStatus: { status: { value: 'available' } } },
              { somethingElse: {} },
              7,
            ],
          },
        ],
      },
    ]);
    const content = read(statuses);
    expect(content.reports.map((r) => r.evseKey)).toEqual(['S2/E3']);
    expect(content.rejected).toEqual([
      { ref: '#0', reason: 'site status is not an object' },
      { ref: '#1', reason: 'site status has no reference' },
      { ref: 'S1', reason: 'energyInfrastructureStationStatus is not a list' },
      { ref: 'S2/E1', reason: 'charging point has no status' },
      { ref: 'S2/E2', reason: 'charging point status is too long to be a status' },
      { ref: 'S3/#0/#1', reason: 'charging point status has no reference' },
      { ref: 'S3/#0/#2', reason: 'refill point status is not a charging point status' },
      { ref: 'S3/#0/#3', reason: 'refill point status is not an object' },
    ]);
  });

  it('names rejected table records apart from status ones, and skips refill points for other energies', () => {
    const table = unwrap(
      readTablePublication(
        tableDoc([
          { versionG: '1' },
          site('S1', [
            { aegiRefillPoint: { idG: 'H1' } },
            { aegiElectricChargingPoint: { versionG: '1' } },
            chargingPoint('E1', [50_000]),
          ]),
        ]),
      ),
    );
    expect([...table.descriptions.keys()]).toEqual(['S1/E1']);
    expect(table.rejected).toEqual([
      { ref: 'table:#0/#0', reason: 'site has no idG' },
      { ref: 'table:S1/#0/#1', reason: 'charging point has no idG' },
    ]);
  });

  it('bounds identifiers from the feed before they become keys', () => {
    const long = 'S'.repeat(500);
    const [only] = read(statusDoc([siteStatus(long, [{ id: 'E1', value: 'available' }])])).reports;
    expect(only?.evseKey.length).toBeLessThan(260);
    expect(only?.evseKey.endsWith('…/E1')).toBe(true);
  });
});
