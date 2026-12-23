/*
 * Builders in the shape of DATEX II 3.7 AFIR JSON as a national access point served it on
 * 2026-12-22 (keys as published; identifiers neutral).
 */
const STATUS = 'aegiEnergyInfrastructureStatusPublication';
const TABLE = 'aegiEnergyInfrastructureTablePublication';

export const container = (
  key: string,
  publication: unknown,
  over: Record<string, unknown> = {},
  completed = true,
) => ({
  messageContainer: {
    payload: [
      {
        modelBaseVersionG: '3',
        versionG: '3.7',
        profileNameG: 'AFIR Energy Infrastructure',
        profileVersionG: '01-00-00',
        [key]: publication,
        ...over,
      },
    ],
    exchangeInformation: {
      messageType: { value: 'payloadDelivery' },
      dynamicInformation: {
        exchangeStatus: { value: 'online' },
        completedPaylod: completed,
        messageSequencingNumber: 0,
        messageGenerationTimestamp: '2026-12-22T23:39:46.800Z',
      },
    },
  },
});
const header = {
  lang: 'en',
  publicationTime: '2026-12-22T23:39:43.848Z',
  publicationCreator: { country: 'XX', nationalIdentifier: 'NAP' },
};

export type Point = { id: string; value?: string; extended?: string; lastUpdated?: string };
const pointStatus = ({ id, value, extended, lastUpdated }: Point) => ({
  aegiElectricChargingPointStatus: {
    reference: { targetClass: 'aegiElectricChargingPoint', idG: id },
    ...(value === undefined ? {} : { status: { value, ...(extended ? { extendedValueG: extended } : {}) } }),
    ...(lastUpdated === undefined ? {} : { lastUpdated }),
  },
});
export const siteStatus = (site: string, points: Point[]) => ({
  reference: { targetClass: 'energyInfrastructureSite', idG: site },
  energyInfrastructureStationStatus: [
    {
      reference: { targetClass: 'energyInfrastructureStation', idG: `${site}*STATION` },
      isAvailable: true,
      refillPointStatus: points.map(pointStatus),
    },
  ],
});
export const statusDoc = (sites: unknown[], over: Record<string, unknown> = {}, completed = true) =>
  container(STATUS, { ...header, energyInfrastructureSiteStatus: sites }, over, completed);

export const chargingPoint = (id: string, socketsW: number[], extra: Record<string, unknown> = {}) => ({
  aegiElectricChargingPoint: {
    idG: id,
    versionG: '2026-12-22T20:17:50.293Z',
    deliveryUnit: { value: 'kWh' },
    currentType: { value: 'dc' },
    availableChargingPower: socketsW.length === 0 ? [] : [Math.max(...socketsW)],
    connector: socketsW.map((w) => ({ connectorType: { value: 'iec62196T2COMBO' }, maxPowerAtSocket: w })),
    ...extra,
  },
});
export const ALL_HOURS = { afacOpenAllHours: {} };
export const site = (
  id: string,
  points: unknown[],
  siteExtra: Record<string, unknown> = {},
  stationExtra = {},
) => ({
  idG: id,
  versionG: '1',
  lastUpdated: '2026-12-22T20:17:50.293Z',
  ...siteExtra,
  energyInfrastructureStation: [
    { idG: `${id}*STATION`, versionG: '1', ...stationExtra, refillPoint: points },
  ],
});
export const tableDoc = (sites: unknown[], over: Record<string, unknown> = {}) =>
  container(
    TABLE,
    {
      ...header,
      energyInfrastructureTable: [{ idG: 'XX*AAA', versionG: '1', energyInfrastructureSite: sites }],
    },
    over,
  );
