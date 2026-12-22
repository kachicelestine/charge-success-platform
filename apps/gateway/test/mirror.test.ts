import { createContractValidator, type OcppFrameRecordV1 } from '@csp/event-contracts';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ConnectionMirror } from '../src/mirror.ts';

const contracts = createContractValidator();

describe('ConnectionMirror', () => {
  it('turns refused records into exactly one MirrorGap per outage, before any later record', async () => {
    await fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 60 }), (accepts) => {
        const taken: OcppFrameRecordV1[] = [];
        let i = 0;
        const mirror = new ConnectionMirror({
          chargerId: 'CP-1',
          connectionId: 'CP-1~x.1',
          sink: {
            offer: (r) => {
              if (!accepts[i++ % accepts.length]) return false;
              taken.push(r);
              return true;
            },
          },
          now: () => '2026-01-05T06:00:00.000Z',
        });
        mirror.opened('ocpp1.6');
        for (let n = 0; n < 40; n++) mirror.frame('ChargerToCsms', `[2,"${n}","Heartbeat",{}]`);
        mirror.close(1000, '', 'Charger');

        // Every record satisfies the contract, seqs strictly increase, and every hole is explained
        // by a MirrorGap that immediately follows it — except a tail that never found room.
        let expected = 0;
        for (const r of taken) {
          expect(contracts.check('ocpp.frames.v1', r).ok).toBe(true);
          if (r.kind === 'MirrorGap') {
            expect(r.fromSeq).toBe(expected);
            expect(r.toSeq).toBe(r.seq - 1);
          } else expect(r.seq).toBe(expected);
          expected = r.seq + 1;
        }
        const total = 42; // opened + 40 frames + closed
        const lastSeq = taken.at(-1)?.seq ?? -1;
        expect(mirror.unreportedGap).toBe(Math.max(0, total + countGaps(taken) - 1 - lastSeq));
      }),
      { numRuns: 300 },
    );
  });

  it('records only the first close, whichever side initiated it', () => {
    const taken: OcppFrameRecordV1[] = [];
    const mirror = new ConnectionMirror({
      chargerId: 'CP-1',
      connectionId: 'c',
      sink: {
        offer: (r) => {
          taken.push(r);
          return true;
        },
      },
    });
    mirror.close(1000, 'bye', 'Csms');
    mirror.close(1006, '', 'Charger');
    expect(taken).toHaveLength(1);
    expect(taken[0]).toMatchObject({ kind: 'ConnectionClosed', initiator: 'Csms' });
  });

  it('never stamps a record earlier than the one before it, even when the wall clock steps back', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -5_000, max: 5_000 }), { minLength: 2, maxLength: 80 }),
        (steps) => {
          const taken: OcppFrameRecordV1[] = [];
          let clock = Date.parse('2026-01-05T06:00:00.000Z');
          let i = 0;
          const mirror = new ConnectionMirror({
            chargerId: 'CP-1',
            connectionId: 'CP-1~x.1',
            sink: { offer: (r) => taken.push(r) > 0 },
            now: () => {
              clock += steps[i++ % steps.length] ?? 0; // forwards and backwards, like NTP or VM time sync
              return new Date(clock).toISOString();
            },
          });
          mirror.opened('ocpp1.6');
          for (let n = 0; n < steps.length; n++) mirror.frame('ChargerToCsms', `[2,"${n}","Heartbeat",{}]`);
          mirror.close(1000, '', 'Charger');

          for (let k = 1; k < taken.length; k++) {
            expect(taken[k]?.seq).toBe(k);
            expect(Date.parse(taken[k]?.at ?? '')).toBeGreaterThanOrEqual(Date.parse(taken[k - 1]?.at ?? ''));
          }
          // Time still follows the clock forwards: the last stamp is the furthest the clock reached.
          const furthest = Math.max(...taken.map((r) => Date.parse(r.at)));
          expect(Date.parse(taken.at(-1)?.at ?? '')).toBe(furthest);
        },
      ),
    );
  });
});

const countGaps = (rs: readonly OcppFrameRecordV1[]) => rs.filter((r) => r.kind === 'MirrorGap').length;
