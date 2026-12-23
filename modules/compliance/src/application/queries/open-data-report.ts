import { err, type Instant, ok, type Result } from '@csp/shared-kernel';
import {
  type AfirDataPack,
  afirAssessedParts,
  assessAfirData,
  EU_AFIR_ART20_DATA_V1,
} from '../../domain/afir-data.ts';
import type { TimeWindow } from '../../domain/status-time.ts';
import {
  assessUkReliability,
  UK_PCPR_2023_REG7_V1,
  type UkReliabilityPack,
  ukAssessedParts,
} from '../../domain/uk-reliability.ts';
import {
  type PollCause,
  UNOBSERVED_CAUSE_V1,
  type UnobservedByCause,
  type UnobservedCausePolicy,
  unobservedByCause,
} from '../../domain/unobserved-cause.ts';
import type { DataQualitySource } from '../ports/data-quality-source.ts';
import type { FeedLabeler } from '../ports/feed-labeler.ts';
import type { StatusTimeSource } from '../ports/status-time-source.ts';

/**
 * The published open-data report: per feed, the region's rule pack, data quality and whose doing
 * the unobserved time was. It is anonymised by construction (ADR 0014, decision 5): feeds appear
 * under keyed labels, ordered by label, never by score; sizes appear only as bands; time appears
 * only as shares, because EVSE-time over a window is the network's size. Spec:
 * `docs/specs/open-data-quality.md`.
 */

/** The region is the law the feed publishes under: UK regulation 7, or EU AFIR Article 20. */
export type Region = 'UK' | 'EU';
/**
 * What a source's licence asks a publication to say (ADR 0017 decision 8): the attribution, the
 * licence, and what this report changed. It names the source, such as a national access point, not
 * an operator.
 */
export type SourceNotice = {
  readonly attribution: string;
  readonly licence: string;
  readonly changes: string;
};

export type FeedInScope = {
  readonly feedId: string;
  readonly region: Region;
  readonly notice?: SourceNotice;
};

export type SizeBand = 'none' | 'under 100' | '100–999' | '1,000–4,999' | '5,000 or more';

/** Wide enough that a band names no network on its own. */
export const sizeBand = (n: number): SizeBand =>
  n <= 0
    ? 'none'
    : n < 100
      ? 'under 100'
      : n < 1_000
        ? '100–999'
        : n < 5_000
          ? '1,000–4,999'
          : '5,000 or more';

/** Shares are published to 4 decimal places (0.01 percentage points), never as raw ratios. */
const share = (a: number, b: number): number | null => (b > 0 ? Math.round((a / b) * 10_000) / 10_000 : null);
const rounded = (x: number | null): number | null => (x === null ? null : Math.round(x * 10_000) / 10_000);
/** How much of the window status time is settled for, as a share: 0 when nothing is. */
const settledShare = (settledUntil: string | null, w: TimeWindow): number => {
  if (settledUntil === null) return 0;
  const until = Math.min(Math.max(Date.parse(settledUntil), w.from), w.to);
  return Math.round(((until - w.from) / (w.to - w.from)) * 10_000) / 10_000;
};
const sharesOf = <K extends string>(t: Readonly<Record<K, number>>): Record<K, number | null> => {
  const total = Object.values<number>(t).reduce((a, b) => a + b, 0);
  return Object.fromEntries(Object.entries<number>(t).map(([k, v]) => [k, share(v, total)])) as Record<
    K,
    number | null
  >;
};

export type UkFigures = {
  readonly pack: UkReliabilityPack['version'];
  readonly target: number;
  readonly rapidEvses: SizeBand;
  /** EVSEs with no published power: whether they are rapid is unknown, so they aren't assessed. */
  readonly powerUnknownEvses: SizeBand;
  readonly law: number | null;
  readonly guidance: number | null;
  readonly reliableOnlyIfIneligible: number | null;
  readonly coverage: number | null;
  /** Shares of rapid time inside access hours. */
  readonly time: Readonly<
    Record<
      'working' | 'ineligible' | 'notWorking' | 'notCovered' | 'unrecognised' | 'unobserved',
      number | null
    >
  >;
};

export type AfirFigures = {
  readonly pack: AfirDataPack['version'];
  readonly completeness: number | null;
  readonly coverage: number | null;
  readonly freshness: 'NotMeasurable';
  /** Shares of every EVSE's time. */
  readonly time: Readonly<
    Record<'complete' | 'blocked' | 'unknown' | 'unrecognised' | 'unobserved', number | null>
  >;
};

/**
 * Shares of the pack's unobserved time. Ours: not polled + not reached. The feed's: refused.
 * Unclear: everything else, backing off after a refusal included.
 */
export type UnobservedShares = {
  readonly policy: UnobservedByCause['policy'];
  readonly ours: number | null;
  readonly notPolled: number | null;
  readonly notReached: number | null;
  readonly feed: number | null;
  readonly unclear: number | null;
  readonly backingOff: number | null;
};

export type FeedReport = {
  readonly label: string;
  readonly region: Region;
  /** EVSEs the last complete poll in the window listed. */
  readonly evses: SizeBand | null;
  /**
   * Facts lost upstream, and the share of the window status time was settled for (1 is all of it):
   * a reader's measure of the input. A share, never an instant, so nothing outside the window shows.
   */
  readonly basis: { readonly gaps: number; readonly settled: number };
  readonly figures: UkFigures | AfirFigures;
  readonly unobserved: UnobservedShares;
  readonly polls: {
    readonly attempted: number;
    readonly complete: number;
    readonly partial: number;
    readonly failed: number;
    readonly byCause: Readonly<Record<PollCause, number>>;
    readonly byKind: Readonly<Record<string, number>>;
  };
  readonly issues: {
    /** Issue onsets per EVSE listed, by kind. */
    readonly onsetsPerEvse: Readonly<Record<string, number | null>>;
    readonly evsesWithIssues: number | null;
    readonly vanished: number | null;
  };
  readonly freshness: {
    readonly polls: number;
    readonly medianAgeMinutes: number | null;
    readonly withoutTimestamp: number | null;
    readonly olderThanADay: number | null;
  };
};

export type OpenDataReport = {
  readonly window: { readonly from: string; readonly to: string };
  readonly policies: {
    readonly statusTime: string;
    readonly carryMinutes: number;
    readonly unobservedCause: UnobservedCausePolicy['version'];
    readonly uk: UkReliabilityPack['version'];
    readonly afir: AfirDataPack['version'];
  };
  readonly feeds: readonly FeedReport[];
  /** Feeds in scope that weren't polled in the window: nothing to report on them. */
  readonly withoutData: number;
  /** The notices of the sources whose data is in the report, once each, in attribution order. */
  readonly sources: readonly SourceNotice[];
};

export type OpenDataReportError =
  | { readonly kind: 'EmptyWindow' }
  /** Two feeds got the same label: publishing would merge them in a reader's eyes. */
  | { readonly kind: 'LabelCollision'; readonly label: string };

export type OpenDataReportDeps = {
  readonly statusTime: StatusTimeSource;
  readonly dataQuality: DataQualitySource;
  readonly labeler: FeedLabeler;
  /** The policy that built the status time: its carry is how long a complete read observes the feed. */
  readonly statusTimePolicy: { readonly version: string; readonly carryMs: number };
  readonly uk?: UkReliabilityPack;
  readonly afir?: AfirDataPack;
  readonly unobservedCause?: UnobservedCausePolicy;
};

const iso = (t: number): string => new Date(t).toISOString();

const unobservedShares = (u: UnobservedByCause): UnobservedShares => {
  const t = u.timeMs;
  const all = t.notPolled + t.backingOff + t.notReached + t.refused + t.unclear;
  return {
    policy: u.policy,
    ours: share(t.notPolled + t.notReached, all),
    notPolled: share(t.notPolled, all),
    notReached: share(t.notReached, all),
    feed: share(t.refused, all),
    unclear: share(t.unclear + t.backingOff, all),
    backingOff: share(t.backingOff, all),
  };
};

/** Use case: the anonymised open-data report for the given feeds over one window. */
export const openDataReport =
  (deps: OpenDataReportDeps) =>
  async (
    feeds: readonly FeedInScope[],
    window: TimeWindow,
  ): Promise<Result<OpenDataReport, OpenDataReportError>> => {
    if (window.to <= window.from) return err({ kind: 'EmptyWindow' });
    const uk = deps.uk ?? UK_PCPR_2023_REG7_V1;
    const afir = deps.afir ?? EU_AFIR_ART20_DATA_V1;
    const policy = deps.unobservedCause ?? UNOBSERVED_CAUSE_V1;
    const carryMs = deps.statusTimePolicy.carryMs;
    const attemptsFrom = (window.from - carryMs) as Instant;

    const out: FeedReport[] = [];
    const labels = new Set<string>();
    const notices = new Map<string, SourceNotice>();
    let withoutData = 0;
    for (const { feedId, region, notice } of feeds) {
      const label = deps.labeler.label(feedId);
      if (labels.has(label)) return err({ kind: 'LabelCollision', label });
      labels.add(label);
      const st = await deps.statusTime.statusTime(feedId, window);
      const dq = await deps.dataQuality.dataQuality(feedId, window, attemptsFrom);
      if (st === null || dq === null || dq.polls.complete + dq.polls.partial + dq.polls.failed === 0) {
        withoutData++;
        continue;
      }
      const parts = region === 'UK' ? ukAssessedParts(uk) : afirAssessedParts;
      const unobserved = unobservedShares(
        unobservedByCause(st.intervals, dq.attempts, window, parts, carryMs, policy),
      );
      let figures: UkFigures | AfirFigures;
      if (region === 'UK') {
        const r = assessUkReliability(st.intervals, window, uk);
        const { outsideHours: _outside, powerUnknown: _unknown, ...assessed } = r.timeMs;
        figures = {
          pack: r.pack,
          target: r.target,
          rapidEvses: sizeBand(r.evses.rapid),
          powerUnknownEvses: sizeBand(r.evses.powerUnknown),
          law: rounded(r.law),
          guidance: rounded(r.guidance),
          reliableOnlyIfIneligible: rounded(r.reliableOnlyIfIneligible),
          coverage: rounded(r.coverage),
          time: sharesOf(assessed),
        };
      } else {
        const r = assessAfirData(st.intervals, window, afir);
        figures = {
          pack: r.pack,
          completeness: rounded(r.completeness),
          coverage: rounded(r.coverage),
          freshness: r.freshness,
          time: sharesOf(r.timeMs),
        };
      }
      const perEvse = (n: number) => (dq.evses === null ? null : share(n, dq.evses));
      if (notice) notices.set(notice.attribution, notice);
      out.push({
        label,
        region,
        evses: dq.evses === null ? null : sizeBand(dq.evses),
        basis: { gaps: st.gaps, settled: settledShare(st.settledUntil, window) },
        figures,
        unobserved,
        polls: {
          attempted: dq.polls.complete + dq.polls.partial + dq.polls.failed,
          ...dq.polls,
        },
        issues: {
          onsetsPerEvse: Object.fromEntries(
            Object.entries(dq.issues)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([k, n]) => [k, perEvse(n ?? 0)]),
          ),
          evsesWithIssues: perEvse(dq.evsesWithIssues),
          vanished: perEvse(dq.vanished),
        },
        freshness: {
          polls: dq.freshness.polls,
          medianAgeMinutes:
            dq.freshness.medianAgeMinutes === null
              ? null
              : Math.round(dq.freshness.medianAgeMinutes * 10) / 10,
          withoutTimestamp: rounded(dq.freshness.withoutTimestamp),
          olderThanADay: rounded(dq.freshness.olderThanADay),
        },
      });
    }
    out.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    return ok({
      window: { from: iso(window.from), to: iso(window.to) },
      policies: {
        statusTime: deps.statusTimePolicy.version,
        carryMinutes: carryMs / 60_000,
        unobservedCause: policy.version,
        uk: uk.version,
        afir: afir.version,
      },
      feeds: out,
      withoutData,
      sources: [...notices.values()].sort((a, b) =>
        a.attribution < b.attribution ? -1 : a.attribution > b.attribution ? 1 : 0,
      ),
    });
  };
