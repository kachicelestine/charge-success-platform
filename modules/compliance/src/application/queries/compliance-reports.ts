import {
  type AfirData,
  type AfirDataPack,
  assessAfirData,
  EU_AFIR_ART20_DATA_V1,
} from '../../domain/afir-data.ts';
import type { TimeWindow } from '../../domain/status-time.ts';
import {
  assessUkReliability,
  UK_PCPR_2023_REG7_V1,
  type UkReliability,
  type UkReliabilityPack,
} from '../../domain/uk-reliability.ts';
import type { StatusTimeSource } from '../ports/status-time-source.ts';

/** What every report carries about its input, so a reader can judge it. */
export type ReportBasis = {
  readonly feedId: string;
  /** Facts lost upstream: the figures may be wrong after a gap. */
  readonly gaps: number;
  readonly settledUntil: string | null;
};

export type UkReliabilityReport = ReportBasis & UkReliability;
export type AfirDataReport = ReportBasis & AfirData;

/** Use cases: apply a rule pack to one feed's status time. Unknown feeds give null. */
export const complianceQueries = (deps: {
  readonly source: StatusTimeSource;
  readonly uk?: UkReliabilityPack;
  readonly afir?: AfirDataPack;
}) => ({
  async ukReliability(feedId: string, window: TimeWindow): Promise<UkReliabilityReport | null> {
    const st = await deps.source.statusTime(feedId, window);
    if (st === null) return null;
    return {
      feedId,
      gaps: st.gaps,
      settledUntil: st.settledUntil,
      ...assessUkReliability(st.intervals, window, deps.uk ?? UK_PCPR_2023_REG7_V1),
    };
  },

  async afirData(feedId: string, window: TimeWindow): Promise<AfirDataReport | null> {
    const st = await deps.source.statusTime(feedId, window);
    if (st === null) return null;
    return {
      feedId,
      gaps: st.gaps,
      settledUntil: st.settledUntil,
      ...assessAfirData(st.intervals, window, deps.afir ?? EU_AFIR_ART20_DATA_V1),
    };
  },
});

export type ComplianceQueries = ReturnType<typeof complianceQueries>;
