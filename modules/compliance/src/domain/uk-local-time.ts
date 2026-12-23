import type { Instant } from '@csp/shared-kernel';
import type { AccessHours, TimeWindow } from './status-time.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 01:00 UTC on the last Sunday of `month` (0-based) in `year`. */
const lastSunday0100Utc = (year: number, month: number): number => {
  const lastDay = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, lastDay.getUTCDate() - lastDay.getUTCDay(), 1);
};

/**
 * UK local time is GMT, except British Summer Time (UTC+1) from 01:00 UTC on the last Sunday of March
 * to 01:00 UTC on the last Sunday of October. Pure calendar arithmetic, so the result never depends
 * on the machine's time zone or its copy of the time-zone database.
 */
export const ukOffsetMs = (t: number): number => {
  const year = new Date(t).getUTCFullYear();
  return t >= lastSunday0100Utc(year, 2) && t < lastSunday0100Utc(year, 9) ? HOUR : 0;
};

/**
 * The instant of a UK wall-clock time, given as ms since the epoch as if the wall clock were UTC.
 * A time skipped when the clocks go forward reads as GMT (an hour later on the wall); a time that
 * happens twice when they go back reads as its first occurrence (BST).
 */
export const ukWallToUtc = (wall: number): number => {
  const asBst = wall - HOUR;
  return ukOffsetMs(asBst) === HOUR ? asBst : wall;
};

/** `HH:MM` → minutes after midnight; `24:00` is the end of the day. */
const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * The parts of a window in which a UK site is open, in UTC, sorted and merged. `Always` and
 * `NotPublished` open the whole window: hours that aren't published can't restrict the assessment.
 * A weekly period whose end isn't after its begin (OCPI forbids it) is read as running past
 * midnight.
 */
export const ukOpenParts = (hours: AccessHours, w: TimeWindow): TimeWindow[] => {
  if (w.to <= w.from) return [];
  if (hours.kind !== 'Weekly') return [w];
  const firstDay = Math.floor((w.from + ukOffsetMs(w.from)) / DAY) - 1;
  const lastDay = Math.floor((w.to + ukOffsetMs(w.to)) / DAY);
  const parts: { from: number; to: number }[] = [];
  for (let day = firstDay; day <= lastDay; day++) {
    // Day 0, 1970-01-01, was a Thursday; OCPI counts Monday as 1 and Sunday as 7.
    const weekday = ((((day + 3) % 7) + 7) % 7) + 1;
    for (const p of hours.periods) {
      if (p.weekday !== weekday) continue;
      const begin = minutes(p.begin);
      const end = minutes(p.end) > begin ? minutes(p.end) : minutes(p.end) + 24 * 60;
      const from = Math.max(w.from, ukWallToUtc(day * DAY + begin * MIN));
      const to = Math.min(w.to, ukWallToUtc(day * DAY + end * MIN));
      if (from < to) parts.push({ from, to });
    }
  }
  parts.sort((a, b) => a.from - b.from);
  const merged: TimeWindow[] = [];
  for (const p of parts) {
    const last = merged.at(-1);
    if (last !== undefined && p.from <= last.to) {
      if (p.to > last.to) merged[merged.length - 1] = { from: last.from, to: p.to as Instant };
    } else merged.push({ from: p.from as Instant, to: p.to as Instant });
  }
  return merged;
};
