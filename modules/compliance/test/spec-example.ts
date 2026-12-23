import type { Instant } from '@csp/shared-kernel';
import type { AccessHours, PublishedStatus, StatusInterval, TimeWindow } from '../src/domain/status-time.ts';

/**
 * The worked example in docs/specs/uk-reliability.md and docs/specs/eu-afir-data.md: five EVSEs of
 * one feed on Monday 21 December 2026, 08:00–18:00 UTC (GMT, so UK local time equals UTC).
 */
export const H = 3_600_000;
const T = Date.parse('2026-12-21T00:00:00.000Z');
export const at = (hour: number) => (T + hour * H) as Instant;
export const WINDOW: TimeWindow = { from: at(8), to: at(18) };

const ocpi = (status: Extract<PublishedStatus, { kind: 'Ocpi' }>['status']): PublishedStatus => ({
  kind: 'Ocpi',
  status,
});
const always: AccessHours = { kind: 'Always' };
const span = (
  evseKey: string,
  from: number,
  to: number,
  status: PublishedStatus | null,
  maxPowerKw: number | null,
  accessHours: AccessHours = always,
): StatusInterval => ({
  evseKey,
  from: at(from),
  to: at(to),
  status,
  description: { maxPowerKw, accessHours },
});

const mondays10to16: AccessHours = {
  kind: 'Weekly',
  periods: [{ weekday: 1, begin: '10:00', end: '16:00' }],
};
const notPublished: AccessHours = { kind: 'NotPublished' };

export const EXAMPLE: readonly StatusInterval[] = [
  span('A', 8, 16, ocpi('Available'), 150),
  span('A', 16, 17, ocpi('OutOfOrder'), 150),
  span('A', 17, 18, null, 150),
  span('B', 8, 12, ocpi('Unknown'), 50, mondays10to16),
  span('B', 12, 18, ocpi('Charging'), 50, mondays10to16),
  span('C', 8, 18, ocpi('Inoperative'), 22),
  span('D', 8, 18, ocpi('Available'), null),
  span('E', 8, 10, ocpi('Planned'), 350, notPublished),
  span('E', 10, 11, ocpi('Blocked'), 350, notPublished),
  span('E', 11, 12, { kind: 'Unrecognised', raw: 'WORKING' }, 350, notPublished),
  span('E', 12, 18, ocpi('Reserved'), 350, notPublished),
];
