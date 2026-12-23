import type { Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import type { AccessHours, OcpiStatus, PublishedStatus, StatusInterval } from '../src/domain/status-time.ts';

const OCPI: readonly OcpiStatus[] = [
  'Available',
  'Blocked',
  'Charging',
  'Inoperative',
  'OutOfOrder',
  'Planned',
  'Removed',
  'Reserved',
  'Unknown',
];
const H = 3_600_000;
export const T0 = Date.parse('2026-12-21T00:00:00.000Z');

const status: fc.Arbitrary<PublishedStatus | null> = fc.oneof(
  fc.constantFrom(...OCPI).map((s): PublishedStatus => ({ kind: 'Ocpi', status: s })),
  fc.constant<PublishedStatus>({ kind: 'Unrecognised', raw: 'WORKING' }),
  fc.constant(null),
);
const hours: fc.Arbitrary<AccessHours> = fc.oneof(
  fc.constant<AccessHours>({ kind: 'Always' }),
  fc.constant<AccessHours>({ kind: 'NotPublished' }),
  fc.constant<AccessHours>({
    kind: 'Weekly',
    periods: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, begin: '07:30', end: '19:00' })),
  }),
);

/** Status intervals of a few EVSEs over about two days; they may overlap, the packs don't mind. */
export const intervals: fc.Arbitrary<StatusInterval[]> = fc.array(
  fc
    .record({
      evseKey: fc.constantFrom('a', 'b', 'c', 'd'),
      start: fc.integer({ min: 0, max: 48 * 60 }),
      minutes: fc.integer({ min: 1, max: 12 * 60 }),
      status,
      kw: fc.constantFrom(null, 22, 49.9, 50, 150),
      hours,
      described: fc.boolean(),
    })
    .map(
      (r): StatusInterval => ({
        evseKey: r.evseKey,
        from: (T0 + r.start * 60_000) as Instant,
        to: (T0 + (r.start + r.minutes) * 60_000) as Instant,
        status: r.status,
        description: r.described ? { maxPowerKw: r.kw, accessHours: r.hours } : null,
      }),
    ),
  { maxLength: 30 },
);

export const windows = fc
  .tuple(fc.integer({ min: -6, max: 60 }), fc.integer({ min: 0, max: 60 }))
  .map(([from, len]) => ({ from: (T0 + from * H) as Instant, to: (T0 + (from + len) * H) as Instant }));
