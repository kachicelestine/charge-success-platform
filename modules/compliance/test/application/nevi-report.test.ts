import { describe, expect, it } from 'vitest';
import type {
  FailureCaseRow,
  FailureCaseSource,
  OutageSegmentRow,
  PortTimeSource,
} from '../../src/application/ports/nevi-sources.ts';
import { neviQueries } from '../../src/application/queries/nevi-report.ts';

const MIN = 60_000;
const DAY = 1440 * MIN;

/** A power cut at 00:05 on the first day; the driver's attempt began the evening before. */
const cut: OutageSegmentRow = {
  chargerId: 'CP-1',
  evseId: 1,
  state: 'Offline',
  stationWide: true,
  previous: 'Up',
  startedAt: '2026-03-02T00:05:00.000Z',
  startedSeq: 40,
  endedAt: '2026-03-02T00:07:00.000Z',
  endedSeq: 41,
  next: 'Up',
};
const attempt: FailureCaseRow = {
  attemptId: 'CP-1#a9',
  chargerId: 'CP-1',
  evseId: 1,
  startedAt: '2026-03-01T23:58:00.000Z',
  decidedAt: '2026-03-02T00:08:00.000Z',
  domain: 'Power',
  confidence: 'direct',
  rule: 'power.stop-reason',
  mrecCode: 'CX015',
  policyVersion: 'attribution/v2',
  revision: 1,
  evidence: [38, 39, 42],
};

const sources = (cases: readonly FailureCaseRow[]) => {
  const asked: { from: string; to: string; limit: number }[] = [];
  const ports: PortTimeSource = {
    portTimeAndOutages: async (r) => {
      const [from, to] = [`${r.fromDay}T00:00:00.000Z`, `${r.toDay}T00:00:00.000Z`];
      return {
        ports: [
          { chargerId: 'CP-1', evseId: 1, time: { upMs: DAY - 2 * MIN, downMs: 0, offlineMs: 2 * MIN } },
        ],
        segments: cut.startedAt < to && (cut.endedAt ?? to) > from ? [cut] : [],
      };
    },
  };
  const failures: FailureCaseSource = {
    failures: async (f) => {
      asked.push(f);
      return cases.filter((c) => c.startedAt >= f.from && c.startedAt < f.to).slice(0, f.limit);
    },
  };
  return { ports, failures, asked };
};

describe('neviQueries.uptime', () => {
  it('reads failure cases from a day before the window or its earliest segment, so an attempt begun the day before counts', async () => {
    const s = sources([attempt]);
    const r = await neviQueries(s).uptime({ fromDay: '2026-03-02', toDay: '2026-03-03' });
    expect(s.asked).toEqual([
      { from: '2026-03-01T00:00:00.000Z', to: '2026-03-03T00:00:00.000Z', limit: 1_000_000 },
    ]);
    if (!r.ok) throw new Error('refused');
    expect(r.value).toMatchObject({ fromDay: '2026-03-02', toDay: '2026-03-03', pack: 'us-nevi-680.116@v1' });
    expect(r.value.exclusions).toMatchObject([
      {
        chargerId: 'CP-1',
        evseId: 1,
        category: 'UtilityInterruption',
        ms: 2 * MIN,
        segment: { startedSeq: 40, endedSeq: 41 },
        failures: [{ attemptId: 'CP-1#a9', evidence: [38, 39, 42] }],
      },
    ]);
    expect(r.value.ports[0]?.uptimeWithExclusionsPct).toBe(100);
  });

  it('reads from a day before a segment that began before the window, and clips it to the window', async () => {
    const s = sources([]);
    const early = { ...cut, startedAt: '2026-03-01T23:50:00.000Z', endedAt: '2026-03-02T00:10:00.000Z' };
    const r = await neviQueries({
      ...s,
      ports: {
        portTimeAndOutages: async (r) => ({ ...(await s.ports.portTimeAndOutages(r)), segments: [early] }),
      },
      failures: s.failures,
    }).uptime({ fromDay: '2026-03-02', toDay: '2026-03-03' });
    expect(s.asked[0]?.from).toBe('2026-02-28T23:50:00.000Z');
    if (!r.ok) throw new Error('refused');
    expect(r.value.counted.NoFailureCase).toBe(1);
  });

  it('refuses a range with more failed attempts than it reads, rather than answer from part of them', async () => {
    const s = sources([attempt, { ...attempt, attemptId: 'CP-1#a10' }]);
    expect(
      await neviQueries({ ...s, maxFailures: 2 }).uptime({ fromDay: '2026-03-02', toDay: '2026-03-03' }),
    ).toEqual({
      ok: false,
      error: { kind: 'TooManyFailures', limit: 2 },
    });
  });
});
