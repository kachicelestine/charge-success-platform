import { describe, expect, it } from 'vitest';
import { loadShown, Refused, rangeFrom, settleAll } from '../src/lib/api.ts';

const scenario = { from: '2026-03-02', to: '2026-03-16' };

describe('rangeFrom', () => {
  it('uses the query string, filling a missing or empty bound from the scenario window', () => {
    expect(rangeFrom({ from: '2026-03-03', to: '2026-03-05' }, scenario)).toEqual({
      range: { from: '2026-03-03', to: '2026-03-05' },
      notice: null,
    });
    expect(rangeFrom({}, scenario)).toEqual({ range: scenario, notice: null });
    expect(rangeFrom({ from: '2026-03-09', to: '' }, scenario)).toEqual({
      range: { from: '2026-03-09', to: '2026-03-16' },
      notice: null,
    });
  });

  it('falls back to the scenario window, with the reason, for days that do not exist or a backwards range', () => {
    for (const sp of [
      { from: '2026-02-31' },
      { from: 'yesterday' },
      { to: '2026-13-01' },
      { from: ['a', 'b'] },
    ]) {
      expect(rangeFrom(sp, scenario)).toEqual({
        range: scenario,
        notice: 'dates must be real days (YYYY-MM-DD)',
      });
    }
    expect(rangeFrom({ from: '2026-03-10', to: '2026-03-04' }, scenario)).toEqual({
      range: scenario,
      notice: '“to” must be after “from”',
    });
  });
});

describe('loadShown', () => {
  const asked = { range: { from: '2024-12-01', to: '2026-03-04' }, notice: null };

  it('shows the scenario window, and why, when the API refuses the range', async () => {
    const calls: string[] = [];
    const shown = await loadShown(asked, scenario, async (r) => {
      calls.push(`${r.from}..${r.to}`);
      if (r.from === '2024-12-01') throw new Refused(400, 'range is limited to 400 days');
      return 'data';
    });
    expect(shown).toEqual({ range: scenario, notice: 'range is limited to 400 days', data: 'data' });
    expect(calls).toEqual(['2024-12-01..2026-03-04', '2026-03-02..2026-03-16']);
  });

  it('lets other failures surface: an outage is not a bad range', async () => {
    await expect(
      loadShown(asked, scenario, async () => {
        throw new Error('/v1/fleet/summary → HTTP 503');
      }),
    ).rejects.toThrow('HTTP 503');
  });

  it('does not retry the scenario window itself when the API refuses it', async () => {
    const refused = new Refused(400, 'nope');
    let calls = 0;
    await expect(
      loadShown({ range: scenario, notice: null }, scenario, async () => {
        calls += 1;
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(calls).toBe(1);
  });
});

describe('settleAll', () => {
  const later = <T>(ms: number, run: () => T) =>
    new Promise<T>((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(run());
        } catch (e) {
          reject(e);
        }
      }, ms),
    );

  it('resolves every request, in order', async () => {
    expect(await settleAll([later(5, () => 'a'), Promise.resolve(2)])).toEqual(['a', 2]);
  });

  it('fails with a slower outage rather than a faster refusal, so the page never falls back over it', async () => {
    const outage = new Error('/v1/fleet/daily → HTTP 503');
    const requests = [
      Promise.reject(new Refused(400, 'range is limited to 400 days')),
      later(5, () => {
        throw outage;
      }),
    ] as const;
    await expect(settleAll(requests)).rejects.toBe(outage);
    await expect(
      loadShown({ range: { from: '2024-12-01', to: '2026-03-04' }, notice: null }, scenario, () =>
        settleAll([
          Promise.reject(new Refused(400, 'range is limited to 400 days')),
          later(5, () => {
            throw outage;
          }),
        ]),
      ),
    ).rejects.toBe(outage);
  });

  it('fails with the refusal when refusals are the only failures', async () => {
    const refused = new Refused(400, 'range is limited to 400 days');
    await expect(settleAll([Promise.reject(refused), Promise.resolve(1)])).rejects.toBe(refused);
  });
});
