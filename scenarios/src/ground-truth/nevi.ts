import type { ManifestEntry } from '../fleet.ts';
import { type FaultDomain, isFailing, LABELS } from './labels.ts';

/**
 * Grades the NEVI pack's exclusions (ADR 0023) against what the simulator did, without the pipeline's
 * answers: an outage segment truly began during a fault when it started inside a driver intent the
 * simulator recorded (from its start, up to but not including its end), at that charger, on the
 * intent's EVSE or station-wide, and the intent's label names the side. The end is open because the
 * next thing can start at that instant: a station fault right as a refused car's session ends began
 * after the refusal, not during it. Offline only: the manifest is in simulation time, which a compressed live run's
 * receive clock doesn't follow.
 */
export type NeviGrade = {
  readonly exclusions: number;
  readonly excludedMs: number;
  /** Exclusions whose segment didn't begin during a fault of the side their category names. */
  readonly wrong: number;
  /** Segments that began during a Power or Vehicle fault: the ones charger data could evidence. */
  readonly evidencable: number;
  readonly evidencableExcluded: number;
};

type Segment = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly stationWide: boolean;
  readonly startedAt: string;
  readonly startedSeq: number;
};
type Exclusion = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly category: 'UtilityInterruption' | 'VehicleFault';
  readonly ms: number;
  readonly segment: { readonly startedSeq: number };
};

const SIDE: Readonly<Record<Exclusion['category'], FaultDomain>> = {
  UtilityInterruption: 'Power',
  VehicleFault: 'Vehicle',
};

/** The labelled sides of the faults a segment began during. */
const sidesAt = (s: Segment, manifest: readonly ManifestEntry[]): Set<FaultDomain> => {
  const t = Date.parse(s.startedAt);
  const sides = new Set<FaultDomain>();
  for (const m of manifest)
    if (
      m.chargerId === s.chargerId &&
      (m.evseId === s.evseId || s.stationWide) &&
      isFailing(m.behavior) &&
      Date.parse(m.from) <= t &&
      t < Date.parse(m.to)
    )
      sides.add(LABELS[m.behavior].domain);
  return sides;
};

export const gradeNevi = (
  manifest: readonly ManifestEntry[],
  segments: readonly Segment[],
  exclusions: readonly Exclusion[],
): NeviGrade => {
  const key = (c: string, e: number, seq: number) => `${c}|${e}|${seq}`;
  const bySegment = new Map(segments.map((s) => [key(s.chargerId, s.evseId, s.startedSeq), s]));
  const excluded = new Set(exclusions.map((x) => key(x.chargerId, x.evseId, x.segment.startedSeq)));
  let wrong = 0;
  for (const x of exclusions) {
    const s = bySegment.get(key(x.chargerId, x.evseId, x.segment.startedSeq));
    const sides = s === undefined ? new Set<FaultDomain>() : sidesAt(s, manifest);
    if (!(sides.size === 1 && sides.has(SIDE[x.category]))) wrong++;
  }
  let evidencable = 0;
  let evidencableExcluded = 0;
  for (const s of segments) {
    const sides = sidesAt(s, manifest);
    if (sides.size !== 1 || !(sides.has('Power') || sides.has('Vehicle'))) continue;
    evidencable++;
    if (excluded.has(key(s.chargerId, s.evseId, s.startedSeq))) evidencableExcluded++;
  }
  return {
    exclusions: exclusions.length,
    excludedMs: exclusions.reduce((t, x) => t + x.ms, 0),
    wrong,
    evidencable,
    evidencableExcluded,
  };
};
