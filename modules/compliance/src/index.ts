/** Public API of the compliance bounded context. */

export type { FeedStatusTime, StatusTimeSource } from './application/ports/status-time-source.ts';
export {
  type AfirDataReport,
  type ComplianceQueries,
  complianceQueries,
  type ReportBasis,
  type UkReliabilityReport,
} from './application/queries/compliance-reports.ts';
export {
  type AfirData,
  type AfirDataClass,
  type AfirDataPack,
  afirDataClass,
  assessAfirData,
  EU_AFIR_ART20_DATA_V1,
} from './domain/afir-data.ts';
export type {
  AccessHours,
  EvseDescription,
  OcpiStatus,
  PublishedStatus,
  StatusInterval,
  TimeWindow,
} from './domain/status-time.ts';
export { ukOffsetMs, ukOpenParts, ukWallToUtc } from './domain/uk-local-time.ts';
export {
  assessUkReliability,
  type Reg7Class,
  reg7Class,
  UK_PCPR_2023_REG7_V1,
  type UkReliability,
  type UkReliabilityPack,
  type UkReliabilityTime,
} from './domain/uk-reliability.ts';
