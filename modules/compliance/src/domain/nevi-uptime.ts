import type { Instant } from '@csp/shared-kernel';
import type { TimeWindow } from './status-time.ts';

/**
 * US NEVI port uptime, 23 CFR 680.116(b), with the exclusions charger data can evidence
 * (docs/specs/nevi-uptime.md, ADR 0023):
 *
 *   µ = (total − (outage − excluded)) / total × 100, for each port, over the window
 *
 * An outage segment is excluded when every failure case about it is a `direct` answer in one domain
 * the pack maps to a permitted category (Power: utility interruption; Vehicle: vehicle fault), and
 * the port came to it from Up and went straight from it back to Up: the whole outage, start to end,
 * is the one the evidence describes. Anything else stays counted, and says why. The pack
 * reads upstream facts as they are (Conformist): these input types mirror charger-health's and
 * diagnostics' query results.
 */
export type NeviCategory = 'UtilityInterruption' | 'VehicleFault';
export type FaultDomain = 'Vehicle' | 'Charger' | 'Power' | 'Service' | 'Unknown';

export type NeviPack = {
  readonly version: string;
  /** A port must be above this, not at it. */
  readonly thresholdPct: number;
  /** The domains whose direct answers evidence a permitted category. */
  readonly categoryOf: Readonly<Partial<Record<FaultDomain, NeviCategory>>>;
};

export const US_NEVI_680_116_V1: NeviPack = {
  version: 'us-nevi-680.116@v1',
  thresholdPct: 97,
  categoryOf: { Power: 'UtilityInterruption', Vehicle: 'VehicleFault' },
};

/** One port's time over the window, as charger-health accrued it. */
export type PortTime = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly upMs: number;
  readonly downMs: number;
  readonly offlineMs: number;
};

/** One outage segment, as charger-health records it; `endedAt`, `endedSeq` and `next` are null while open. */
export type OutageSegment = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly state: 'Down' | 'Offline';
  readonly stationWide: boolean;
  /** The state the port came from; another outage state means this segment continues a longer outage. */
  readonly previous: 'Up' | 'Down' | 'Offline' | 'Unknown';
  readonly startedAt: Instant;
  readonly startedSeq: number;
  readonly endedAt: Instant | null;
  readonly endedSeq: number | null;
  readonly next: 'Up' | 'Down' | 'Offline' | 'Unknown' | null;
};

/** One failed attempt's answer, as diagnostics serves it (its latest revision). */
export type FailureCase = {
  readonly attemptId: string;
  readonly chargerId: string;
  readonly evseId: number;
  readonly startedAt: Instant;
  readonly decidedAt: Instant;
  readonly domain: FaultDomain;
  readonly confidence: 'direct' | 'pattern' | 'none';
  readonly rule: string;
  readonly mrecCode: string | null;
  readonly policyVersion: string;
  readonly revision: number;
  readonly evidence: readonly number[];
};

/** Why an outage segment stays counted. */
export type CountedReason =
  /** No failed attempt was under way where and when it started. */
  | 'NoFailureCase'
  /** The cases about it name another side, or name it only by pattern. */
  | 'NotPowerOrVehicle'
  /** Some cases about it evidence a category and others don't, or two categories. */
  | 'ConflictingAnswers'
  /** It hadn't ended: nothing shows the port would otherwise have worked. */
  | 'StillOpen'
  /** The port went from it to another outage state, not back to Up. */
  | 'NotFollowedByUp'
  /** It continues an outage that began in another state: its cases don't speak for that start. */
  | 'AfterAnotherOutage';

export const COUNTED_REASONS: readonly CountedReason[] = [
  'NoFailureCase',
  'NotPowerOrVehicle',
  'ConflictingAnswers',
  'StillOpen',
  'NotFollowedByUp',
  'AfterAnotherOutage',
];

export type NeviExclusion = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly category: NeviCategory;
  /** The part of the segment inside the window, [from, to). */
  readonly from: Instant;
  readonly to: Instant;
  readonly ms: number;
  readonly segment: {
    readonly state: 'Down' | 'Offline';
    readonly stationWide: boolean;
    readonly startedSeq: number;
    readonly endedSeq: number;
  };
  /** Every failure case about the segment: the evidence an operator would file. */
  readonly failures: readonly {
    readonly attemptId: string;
    readonly rule: string;
    readonly mrecCode: string | null;
    readonly policyVersion: string;
    readonly revision: number;
    readonly evidence: readonly number[];
  }[];
};

export type NeviPortUptime = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly totalMs: number;
  readonly outageMs: number;
  readonly excludedMs: number;
  readonly uptimePct: number | null;
  readonly uptimeWithExclusionsPct: number | null;
  readonly aboveThreshold: boolean | null;
  readonly aboveThresholdWithExclusions: boolean | null;
};

export type NeviUptime = {
  readonly pack: string;
  readonly thresholdPct: number;
  readonly fleet: {
    readonly ports: number;
    readonly totalMs: number;
    readonly outageMs: number;
    readonly excludedMs: number;
    readonly excludedMsByCategory: Readonly<Record<NeviCategory, number>>;
    readonly uptimePct: number | null;
    readonly uptimeWithExclusionsPct: number | null;
    readonly portsAboveThreshold: number;
    readonly portsAboveThresholdWithExclusions: number;
  };
  readonly ports: readonly NeviPortUptime[];
  readonly exclusions: readonly NeviExclusion[];
  /** Outage segments in the window that stay counted, by why. */
  readonly counted: Readonly<Record<CountedReason, number>>;
};

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** µ over the window; null when the port has no observed time. */
export const neviPct = (totalMs: number, outageMs: number, excludedMs: number): number | null =>
  totalMs === 0 ? null : ((totalMs - (outageMs - Math.min(excludedMs, outageMs))) / totalMs) * 100;

/** The cases about a segment: same charger, its port or a station-wide segment, started during the attempt. */
export const casesAbout = (s: OutageSegment, cases: readonly FailureCase[]): FailureCase[] =>
  cases.filter(
    (c) =>
      c.chargerId === s.chargerId &&
      (c.evseId === s.evseId || s.stationWide) &&
      c.startedAt <= s.startedAt &&
      s.startedAt <= c.decidedAt,
  );

/** The category a segment's cases evidence, or why they don't. */
export const verdictOf = (
  s: OutageSegment,
  about: readonly FailureCase[],
  pack: NeviPack,
): { readonly category: NeviCategory } | { readonly counted: CountedReason } => {
  if (about.length === 0) return { counted: 'NoFailureCase' };
  const categories = about.map((c) => (c.confidence === 'direct' ? pack.categoryOf[c.domain] : undefined));
  const first = categories[0];
  if (categories.every((c) => c === undefined)) return { counted: 'NotPowerOrVehicle' };
  if (first === undefined || categories.some((c) => c !== first)) return { counted: 'ConflictingAnswers' };
  if (s.endedAt === null) return { counted: 'StillOpen' };
  if (s.next !== 'Up') return { counted: 'NotFollowedByUp' };
  if (s.previous === 'Down' || s.previous === 'Offline') return { counted: 'AfterAnotherOutage' };
  return { category: first };
};

export const assessNeviUptime = (
  window: TimeWindow,
  ports: readonly PortTime[],
  segments: readonly OutageSegment[],
  cases: readonly FailureCase[],
  pack: NeviPack = US_NEVI_680_116_V1,
): NeviUptime => {
  const counted = Object.fromEntries(COUNTED_REASONS.map((r) => [r, 0])) as Record<CountedReason, number>;
  const exclusions: NeviExclusion[] = [];
  // Cases grouped by charger once, so matching scans one charger's cases per segment, not the fleet's.
  const casesOf = new Map<string, FailureCase[]>();
  for (const c of cases) {
    const list = casesOf.get(c.chargerId);
    if (list === undefined) casesOf.set(c.chargerId, [c]);
    else list.push(c);
  }
  for (const s of segments) {
    const from = Math.max(s.startedAt, window.from);
    const to = Math.min(s.endedAt ?? window.to, window.to);
    if (to <= from) continue; // nothing of it inside the window
    const about = casesAbout(s, casesOf.get(s.chargerId) ?? []);
    const v = verdictOf(s, about, pack);
    if ('counted' in v) {
      counted[v.counted]++;
      continue;
    }
    exclusions.push({
      chargerId: s.chargerId,
      evseId: s.evseId,
      category: v.category,
      from: from as Instant,
      to: to as Instant,
      ms: to - from,
      segment: {
        state: s.state,
        stationWide: s.stationWide,
        startedSeq: s.startedSeq,
        endedSeq: s.endedSeq ?? s.startedSeq,
      },
      failures: [...about]
        .sort((a, b) => a.startedAt - b.startedAt || byCode(a.attemptId, b.attemptId))
        .map((c) => ({
          attemptId: c.attemptId,
          rule: c.rule,
          mrecCode: c.mrecCode,
          policyVersion: c.policyVersion,
          revision: c.revision,
          evidence: c.evidence,
        })),
    });
  }
  exclusions.sort(
    (a, b) =>
      byCode(a.chargerId, b.chargerId) || a.evseId - b.evseId || a.segment.startedSeq - b.segment.startedSeq,
  );

  const excludedBy = new Map<string, number>();
  for (const e of exclusions) {
    const k = `${e.chargerId}|${e.evseId}`;
    excludedBy.set(k, (excludedBy.get(k) ?? 0) + e.ms);
  }
  const above = (pct: number | null) => (pct === null ? null : pct > pack.thresholdPct);
  const portRows = [...ports]
    .sort((a, b) => byCode(a.chargerId, b.chargerId) || a.evseId - b.evseId)
    .map((p): NeviPortUptime => {
      const totalMs = p.upMs + p.downMs + p.offlineMs;
      const outageMs = p.downMs + p.offlineMs;
      const excludedMs = Math.min(excludedBy.get(`${p.chargerId}|${p.evseId}`) ?? 0, outageMs);
      const uptimePct = neviPct(totalMs, outageMs, 0);
      const uptimeWithExclusionsPct = neviPct(totalMs, outageMs, excludedMs);
      return {
        chargerId: p.chargerId,
        evseId: p.evseId,
        totalMs,
        outageMs,
        excludedMs,
        uptimePct,
        uptimeWithExclusionsPct,
        aboveThreshold: above(uptimePct),
        aboveThresholdWithExclusions: above(uptimeWithExclusionsPct),
      };
    });

  const sum = (f: (p: NeviPortUptime) => number) => portRows.reduce((t, p) => t + f(p), 0);
  const [totalMs, outageMs, excludedMs] = [
    sum((p) => p.totalMs),
    sum((p) => p.outageMs),
    sum((p) => p.excludedMs),
  ];
  const excludedMsByCategory: Record<NeviCategory, number> = { UtilityInterruption: 0, VehicleFault: 0 };
  for (const e of exclusions) excludedMsByCategory[e.category] += e.ms;
  return {
    pack: pack.version,
    thresholdPct: pack.thresholdPct,
    fleet: {
      ports: portRows.length,
      totalMs,
      outageMs,
      excludedMs,
      excludedMsByCategory,
      uptimePct: neviPct(totalMs, outageMs, 0),
      uptimeWithExclusionsPct: neviPct(totalMs, outageMs, excludedMs),
      portsAboveThreshold: portRows.filter((p) => p.aboveThreshold === true).length,
      portsAboveThresholdWithExclusions: portRows.filter((p) => p.aboveThresholdWithExclusions === true)
        .length,
    },
    ports: portRows,
    exclusions,
    counted,
  };
};
