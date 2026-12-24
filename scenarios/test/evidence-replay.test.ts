import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkCompleteness, type EvidenceRow, mirrorOrder } from '../src/index.ts';

const row = (connection: string, seq: number, receivedAt: number, charger = 'SIM-001'): EvidenceRow => ({
  charger_id: charger,
  connection_id: connection,
  seq,
  received_at: new Date(receivedAt).toISOString(),
  kind: 'Frame',
  direction: 'ChargerToCsms',
  raw: `[2,"${seq}","Heartbeat",{}]`,
  detail: {},
});

describe('mirrorOrder: replaying evidence in the order the gateway mirrored it', () => {
  it('keeps seq order within a connection when the receive clock stepped backwards (live run, 13 ms)', () => {
    const t = Date.parse('2026-12-21T23:13:41.000Z');
    const rows = [
      row('c1', 59, t + 162),
      row('c1', 58, t + 175),
      row('c1', 57, t + 161),
      row('c1', 60, t + 180),
    ];
    expect(mirrorOrder(rows).map((r) => r.seq)).toEqual([57, 58, 59, 60]);
  });

  it('for any receive times: per-connection seq order, every row exactly once, chargers apart', async () => {
    const conn = fc.record({
      charger: fc.constantFrom('SIM-001', 'SIM-002'),
      connection: fc.constantFrom('a', 'b', 'c'),
      times: fc.array(fc.integer({ min: 0, max: 10_000 }), { minLength: 1, maxLength: 20 }),
    });
    await fc.assert(
      fc.property(
        fc.uniqueArray(conn, { selector: (c) => `${c.charger}/${c.connection}`, maxLength: 5 }),
        (cs) => {
          const rows = cs.flatMap((c) =>
            c.times.map((ms, seq) => row(`${c.charger}~${c.connection}`, seq, ms, c.charger)),
          );
          const ordered = mirrorOrder([...rows].reverse());
          expect(ordered).toHaveLength(rows.length);
          expect(new Set(ordered)).toEqual(new Set(rows));
          const last = new Map<string, number>();
          let charger = '';
          for (const r of ordered) {
            expect(r.charger_id >= charger).toBe(true); // one charger's rows together, in code order
            charger = r.charger_id;
            expect(r.seq).toBe((last.get(r.connection_id) ?? -1) + 1);
            last.set(r.connection_id, r.seq);
          }
        },
      ),
    );
  });

  it('interleaves a reconnect by receive time: the old connection before the new one', () => {
    const rows = [row('new', 0, 2_000), row('old', 1, 1_500), row('new', 1, 2_100), row('old', 0, 1_000)];
    expect(mirrorOrder(rows).map((r) => `${r.connection_id}:${r.seq}`)).toEqual([
      'old:0',
      'old:1',
      'new:0',
      'new:1',
    ]);
  });
});

describe('checkCompleteness', () => {
  it('flags a charger whose stored CALLs fall short of what it sent', () => {
    const rows = [row('c1', 0, 1), row('c1', 1, 2)];
    const manifest = {
      scenario: 'x',
      seed: 1,
      chargers: [{ chargerId: 'SIM-001', version: '1.6', connections: 1, callsSent: 3 }],
    };
    expect(checkCompleteness(rows, manifest).join(' ')).toMatch(/SIM-001: sent 3 CALLs, 2 stored/);
  });
});
