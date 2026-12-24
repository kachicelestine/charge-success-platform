/** Public API of the compliance bounded context. */

export { createHmacFeedLabeler, MIN_LABEL_KEY_LENGTH } from './adapters/outbound/hmac-feed-labeler.ts';
export { renderOpenDataReportMarkdown } from './adapters/outbound/markdown-report.ts';
export type { DataQualitySource, FeedDataQuality } from './application/ports/data-quality-source.ts';
export type { FeedLabeler } from './application/ports/feed-labeler.ts';
export type {
  FailureCaseRow,
  FailureCaseSource,
  OutageSegmentRow,
  PortTimeRow,
  PortTimeSource,
} from './application/ports/nevi-sources.ts';
export type { FeedStatusTime, StatusTimeSource } from './application/ports/status-time-source.ts';
export {
  type AfirDataReport,
  type ComplianceQueries,
  complianceQueries,
  type ReportBasis,
  type UkReliabilityReport,
} from './application/queries/compliance-reports.ts';
export {
  type NeviQueries,
  type NeviReport,
  type NeviReportError,
  neviQueries,
} from './application/queries/nevi-report.ts';
export {
  type AfirFigures,
  type FeedInScope,
  type FeedReport,
  type OpenDataReport,
  type OpenDataReportDeps,
  type OpenDataReportError,
  openDataReport,
  type Region,
  type SizeBand,
  type SourceNotice,
  sizeBand,
  type UkFigures,
  type UnobservedShares,
} from './application/queries/open-data-report.ts';
export {
  type AfirData,
  type AfirDataClass,
  type AfirDataPack,
  afirAssessedParts,
  afirDataClass,
  assessAfirData,
  EU_AFIR_ART20_DATA_V1,
} from './domain/afir-data.ts';
export {
  assessNeviUptime,
  COUNTED_REASONS,
  type CountedReason,
  type NeviCategory,
  type NeviExclusion,
  type NeviPack,
  type NeviPortUptime,
  type NeviUptime,
  neviPct,
  US_NEVI_680_116_V1,
} from './domain/nevi-uptime.ts';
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
  ukAssessedParts,
} from './domain/uk-reliability.ts';
export {
  type AssessedParts,
  causeOf,
  type PollAttempt,
  type PollCause,
  UNOBSERVED_CAUSE_V1,
  type UnobservedByCause,
  type UnobservedCause,
  type UnobservedCausePolicy,
  unobservedByCause,
} from './domain/unobserved-cause.ts';
