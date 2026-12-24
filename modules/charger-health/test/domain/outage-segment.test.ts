import type { ChargerId, Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HealthObservation } from '../../src/domain/observation.ts';
import { isOutage, type SegmentChange, segmentChanges } from '../../src/domain/outage-segment.ts';
import {
  applyHealthObservation,
  emptyStationHealth,
  type HealthEvent,
  type StationHealth,
} from '../../src/domain/station-health.ts';
import { addTime, zeroTime } from '../../src/domain/uptime.ts';

const T0 = Date.parse('2026-01-05T10:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => ms as Instant;

const run = (obs: readonly HealthObservation[]) => {
  let s: StationHealth = emptyStationHealth('CP-O' as ChargerId);
  const events: HealthEvent[] = [];
  let total = zeroTime;
  for (const o of obs) {
    const r = applyHealthObservation(s, o);
    s = r.state;
    events.push(...r.events);
    for (const a of r.accruals) total = addTime(total, a.time);
  }
  return { s, events, total };
};

/** Two ports up from T0. */
const upAt = (t: number): HealthObservation[] => [
  { seq: 1, at: at(t), kind: 'Connected' },
  { seq: 2, at: at(t), kind: 'StatusReported', evseId: 1, availability: 'Available' },
  { seq: 3, at: at(t), kind: 'StatusReported', evseId: 2, availability: 'Available' },
];

describe('PortStateChanged', () => {
  it('carries the seq of the charger event that changed the port, and whether the station caused it', () => {
    const { events } = run([
      ...upAt(T0),
      { seq: 4, at: at(T0 + MIN), kind: 'StatusReported', evseId: 1, availability: 'Faulted' },
      { seq: 5, at: at(T0 + 2 * MIN), kind: 'StatusReported', evseId: 1, availability: 'Available' },
      { seq: 6, at: at(T0 + 3 * MIN), kind: 'StatusReported', evseId: 0, availability: 'Faulted' },
      { seq: 7, at: at(T0 + 4 * MIN), kind: 'StatusReported', evseId: 0, availability: 'Available' },
      { seq: 8, at: at(T0 + 5 * MIN), kind: 'Disconnected' },
      { seq: 9, at: at(T0 + 7 * MIN), kind: 'Connected' },
    ]);
    expect(
      events.filter((e) => e.from !== 'Unknown').map((e) => [e.seq, e.evseId, e.from, e.to, e.stationWide]),
    ).toEqual([
      [4, 1, 'Up', 'Down', false], // the port's own fault
      [5, 1, 'Down', 'Up', false],
      [6, 1, 'Up', 'Down', true], // EVSE 0 takes every port down
      [6, 2, 'Up', 'Down', true],
      [7, 1, 'Down', 'Up', false],
      [7, 2, 'Down', 'Up', false],
      [8, 1, 'Up', 'Offline', true], // the connection is the station's
      [8, 2, 'Up', 'Offline', true],
      [9, 1, 'Offline', 'Up', false],
      [9, 2, 'Offline', 'Up', false],
    ]);
  });
});

describe('segmentChanges', () => {
  it('opens a segment on entering an outage, closes it on leaving, and does both between outage states', () => {
    const { events } = run([
      ...upAt(T0),
      { seq: 4, at: at(T0 + MIN), kind: 'StatusReported', evseId: 1, availability: 'Faulted' },
      { seq: 5, at: at(T0 + 2 * MIN), kind: 'Disconnected' },
      { seq: 6, at: at(T0 + 4 * MIN), kind: 'Connected' },
      { seq: 7, at: at(T0 + 5 * MIN), kind: 'StatusReported', evseId: 1, availability: 'Available' },
    ]);
    const port1 = segmentChanges(events.filter((e) => e.evseId === 1));
    expect(port1).toEqual<SegmentChange[]>([
      {
        kind: 'Open',
        segment: {
          evseId: 1,
          state: 'Down',
          stationWide: false,
          previous: 'Up',
          startedAt: at(T0 + MIN),
          startedSeq: 4,
        },
      },
      { kind: 'Close', evseId: 1, endedAt: at(T0 + 2 * MIN), endedSeq: 5, next: 'Offline' },
      {
        kind: 'Open',
        segment: {
          evseId: 1,
          state: 'Offline',
          stationWide: true,
          previous: 'Down',
          startedAt: at(T0 + 2 * MIN),
          startedSeq: 5,
        },
      },
      // Back online, still faulted: Offline gives way to Down, which the port's own status ends.
      { kind: 'Close', evseId: 1, endedAt: at(T0 + 4 * MIN), endedSeq: 6, next: 'Down' },
      {
        kind: 'Open',
        // It continues the outage: compliance never excludes a segment that came from another one.
        segment: {
          evseId: 1,
          state: 'Down',
          stationWide: false,
          previous: 'Offline',
          startedAt: at(T0 + 4 * MIN),
          startedSeq: 6,
        },
      },
      { kind: 'Close', evseId: 1, endedAt: at(T0 + 5 * MIN), endedSeq: 7, next: 'Up' },
    ]);
  });

  it('opens nothing for Up and Unknown, and a first report of Faulted opens a segment from Unknown', () => {
    const { events } = run([
      { seq: 1, at: at(T0), kind: 'Connected' },
      { seq: 2, at: at(T0), kind: 'StatusReported', evseId: 1, availability: 'Faulted' },
      { seq: 3, at: at(T0 + MIN), kind: 'StatusReported', evseId: 1, availability: 'Available' },
      { seq: 4, at: at(T0 + 2 * MIN), kind: 'StatusReported', evseId: 1, availability: 'Occupied' },
    ]);
    const changes = segmentChanges(events);
    expect(changes.map((c) => c.kind)).toEqual(['Open', 'Close']);
    expect(changes[0]).toMatchObject({ segment: { previous: 'Unknown' } });
  });

  // The property that lets compliance trust a segment's length: the segments of a port add up to
  // exactly the outage time uptime accrued, whatever the charger sent.
  it('closed segments add up to the accrued outage time, and a port never has two open', () => {
    const obsArb = fc
      .array(
        fc.oneof(
          fc.record({
            kind: fc.constant('StatusReported' as const),
            evseId: fc.integer({ min: 0, max: 2 }),
            availability: fc.constantFrom('Available', 'Occupied', 'Reserved', 'Unavailable', 'Faulted'),
          }),
          fc.record({
            kind: fc.constantFrom('Connected' as const, 'Disconnected' as const, 'TimeAdvanced' as const),
          }),
        ),
        { maxLength: 40 },
      )
      .chain((kinds) =>
        fc
          .array(fc.integer({ min: -2 * MIN, max: 10 * MIN }), {
            minLength: kinds.length,
            maxLength: kinds.length,
          })
          .map((steps) => {
            let t = T0;
            return kinds.map((k, i) => {
              t += steps[i] ?? 0; // steps may go back: a late event never moves time backwards
              return { ...k, seq: i + 1, at: at(t) } as HealthObservation;
            });
          }),
      );
    fc.assert(
      fc.property(obsArb, (obs) => {
        // Close every open segment at the end with one last observation, so all are closed.
        const last = Math.max(T0, ...obs.map((o) => o.at)) + MIN;
        const { events, total } = run([...obs, { seq: obs.length + 1, at: at(last), kind: 'TimeAdvanced' }]);
        const open = new Map<number, number>();
        let closedMs = 0;
        for (const c of segmentChanges(events)) {
          if (c.kind === 'Open') {
            expect(open.has(c.segment.evseId)).toBe(false);
            open.set(c.segment.evseId, c.segment.startedAt);
          } else {
            const from = open.get(c.evseId);
            expect(from).toBeDefined();
            closedMs += c.endedAt - (from ?? 0);
            open.delete(c.evseId);
          }
        }
        // Time still open at the end has been accrued up to `last` too.
        const openMs = [...open.values()].reduce((s, from) => s + (last - from), 0);
        expect(closedMs + openMs).toBe(total.downMs + total.offlineMs);
      }),
    );
  });

  it('names Down and Offline as outage states, and nothing else', () => {
    expect((['Up', 'Down', 'Offline', 'Unknown'] as const).filter(isOutage)).toEqual(['Down', 'Offline']);
  });
});
