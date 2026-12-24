import type { ChargerId, Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyPowerObservation,
  emptyStationPower,
  POWER_POLICY_V1,
  type PowerEvent,
  type PowerObservation,
  type StationPower,
} from '../../src/domain/station-power.ts';

const T0 = Date.parse('2026-03-02T17:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => ms as Instant;
const p = POWER_POLICY_V1;
/** An observation before it gets its seq (Omit that distributes over the union). */
type Unnumbered = PowerObservation extends infer O
  ? O extends PowerObservation
    ? Omit<O, 'seq'>
    : never
  : never;

/** Builds observations with gap-free seqs, the way charger-events.v1 numbers them. */
const builder = () => {
  let seq = 0;
  let n = 0;
  const obs: PowerObservation[] = [];
  return {
    obs,
    /**
     * One transaction: a start, one reading a minute (offered, drawn), then its end a minute after
     * the last reading. Returns when it ended.
     */
    session(
      start: number,
      offers: readonly (number | null)[],
      o: { evse?: number; drawn?: number; ref?: string; noStart?: boolean } = {},
    ): number {
      const ref = o.ref ?? `CP/${++n}`;
      const evseId = o.evse ?? 1;
      if (!o.noStart)
        obs.push({ seq: ++seq, at: at(start), kind: 'TransactionStarted', transactionRef: ref, evseId });
      for (const [i, offeredW] of offers.entries())
        obs.push({
          seq: ++seq,
          at: at(start + (i + 1) * MIN),
          kind: 'Sampled',
          transactionRef: ref,
          evseId,
          offeredW,
          drawnW: offeredW === null ? null : Math.min(o.drawn ?? 48_000, offeredW),
        });
      const end = start + (offers.length + 1) * MIN;
      obs.push({ seq: ++seq, at: at(end), kind: 'TransactionEnded', transactionRef: ref, evseId });
      return end;
    },
    /** Back-to-back sessions, `gapMin` minutes apart, each offered a flat amount. */
    queue(start: number, flat: readonly number[], gapMin = 2): number {
      let t = start;
      for (const w of flat) t = this.session(t, [w, w, w]) + gapMin * MIN;
      return t;
    },
    push(o: Unnumbered) {
      obs.push({ ...o, seq: ++seq } as PowerObservation);
    },
  };
};

const play = (
  obs: readonly PowerObservation[],
  from: StationPower = emptyStationPower('CP' as ChargerId),
) => {
  let s = from;
  const events: PowerEvent[] = [];
  for (const o of obs) {
    const r = applyPowerObservation(s, o, p);
    s = r.state;
    events.push(...r.events);
  }
  return { state: s, events, verdicts: events.map((e) => e.session.supply) };
};

describe('StationPower: a session against the most the station has offered', () => {
  it('a session offered its rating throughout is Full, whatever the car drew', () => {
    const b = builder();
    b.session(T0, [50_000, 50_000, 50_000], { drawn: 7_000 }); // a car that charges slowly
    const { events, state } = play(b.obs);
    expect(events).toHaveLength(1);
    expect(events[0]?.session).toMatchObject({
      supply: 'Full',
      lowestOfferedW: 50_000,
      meanOfferedW: 50_000,
      meanDrawnW: 7_000,
      referenceW: 50_000,
      chain: 1,
      startedAt: T0,
      sourceSeq: 5,
      policyVersion: 'power/v1',
    });
    // The lowest reading (the first of equals) and the end.
    expect(events[0]?.session.evidence).toEqual([2, 5]);
    expect(state.referenceW).toBe(50_000);
  });

  it('one session offered less is Limited: one session cannot say why', () => {
    const b = builder();
    b.session(T0, [50_000]);
    b.session(T0 + 60 * MIN, [25_000, 25_000]);
    b.session(T0 + 120 * MIN, [0, 0, 0]); // nothing offered, but nothing before it fell
    expect(play(b.obs).verdicts).toEqual(['Full', 'Limited', 'Limited']);
  });

  it('the reference is the most offered and only grows: a station back at 30 kW stays Limited', () => {
    const b = builder();
    b.session(T0, [50_000]);
    b.session(T0 + 60 * MIN, [30_000]);
    b.session(T0 + 120 * MIN, [30_000]);
    const { verdicts, state } = play(b.obs);
    expect(verdicts).toEqual(['Full', 'Limited', 'Limited']);
    expect(state.referenceW).toBe(50_000);
  });
});

describe('StationPower: back-to-back sessions that drain the site', () => {
  it('an offer that falls session over session is Depleting, then Exhausted at nothing to offer', () => {
    const b = builder();
    b.queue(T0, [50_000, 28_000, 12_000, 0, 0]);
    const { events, verdicts } = play(b.obs);
    expect(verdicts).toEqual(['Full', 'Limited', 'Depleting', 'Exhausted', 'Exhausted']);
    expect(events.map((e) => e.session.chain)).toEqual([1, 2, 3, 4, 5]);
    // The evidence is the whole fall: each session's lowest reading and its end.
    const exhausted = events[3]?.session;
    expect(exhausted?.evidence).toEqual([2, 5, 7, 10, 12, 15, 17, 20]);
  });

  it('a queue at full power drains nothing: every session is Full', () => {
    const b = builder();
    b.queue(T0, [50_000, 50_000, 50_000, 50_000, 50_000, 50_000]);
    expect(new Set(play(b.obs).verdicts)).toEqual(new Set(['Full']));
  });

  it('a gap longer than the chain gap breaks the chain: an empty session after it is only Limited', () => {
    const b = builder();
    const t = b.queue(T0, [50_000, 28_000, 12_000]);
    b.session(t - 2 * MIN + 16 * MIN, [0, 0, 0]); // 16 minutes after the last one ended
    const { verdicts, events } = play(b.obs);
    expect(verdicts).toEqual(['Full', 'Limited', 'Depleting', 'Limited']);
    expect(events[3]?.session.chain).toBe(1);
  });

  it('a gap of exactly the chain gap still continues the chain', () => {
    const b = builder();
    const t = b.queue(T0, [50_000, 28_000, 12_000]);
    b.session(t - 2 * MIN + 15 * MIN, [0, 0, 0]);
    expect(play(b.obs).verdicts).toEqual(['Full', 'Limited', 'Depleting', 'Exhausted']);
  });

  it('two falling sessions are not a pattern: the fall needs three', () => {
    const b = builder();
    b.session(T0 - 120 * MIN, [50_000]);
    b.queue(T0, [30_000, 0]);
    expect(play(b.obs).verdicts).toEqual(['Full', 'Limited', 'Limited']);
  });

  it('an offer that falls but stays above half the reference is not depleting', () => {
    const b = builder();
    b.session(T0 - 120 * MIN, [50_000]);
    b.queue(T0, [45_000, 40_000, 35_000, 30_000, 26_000]);
    expect(play(b.obs).verdicts).toEqual(['Full', 'Full', 'Limited', 'Limited', 'Limited', 'Limited']);
  });

  it('a fall that drops less than a quarter of the reference is not depleting', () => {
    const b = builder();
    b.session(T0 - 120 * MIN, [50_000]);
    b.queue(T0, [30_000, 27_000, 24_000, 18_000]); // ≤ half from the third on, but only 12 kW down
    expect(play(b.obs).verdicts).toEqual(['Full', 'Limited', 'Limited', 'Limited', 'Limited']);
  });

  it('a rise breaks the fall; a rise within the tolerance does not', () => {
    const broken = builder();
    broken.queue(T0, [50_000, 20_000, 45_000, 10_000]);
    expect(play(broken.obs).verdicts).toEqual(['Full', 'Limited', 'Full', 'Limited']);
    const tolerated = builder();
    tolerated.queue(T0, [50_000, 28_000, 30_000, 12_000]); // +2 kW: within 5% of 50 kW
    expect(play(tolerated.obs).verdicts).toEqual(['Full', 'Limited', 'Limited', 'Depleting']);
  });

  it('judges the fall on each session’s lowest offer, not its mean', () => {
    const b = builder();
    b.session(T0, [50_000, 50_000, 40_000]);
    b.session(T0 + 6 * MIN, [40_000, 20_000]);
    b.session(T0 + 11 * MIN, [20_000, 5_000]);
    const { events } = play(b.obs);
    expect(events.map((e) => [e.session.supply, e.session.lowestOfferedW])).toEqual([
      ['Limited', 40_000],
      ['Limited', 20_000],
      ['Exhausted', 5_000],
    ]);
  });

  it('overlapping sessions on two EVSEs share one chain: the battery is the station’s', () => {
    const b = builder();
    b.session(T0, [50_000, 50_000, 40_000, 30_000], { evse: 1 });
    b.session(T0 + 2 * MIN, [40_000, 30_000, 20_000, 12_000], { evse: 2 });
    b.session(T0 + 6 * MIN, [12_000, 6_000, 0], { evse: 1 });
    expect(play(b.obs).verdicts).toEqual(['Limited', 'Limited', 'Exhausted']);
  });
});

describe('StationPower: what it cannot judge', () => {
  it('a session without Power.Offered readings is Unknown and breaks the chain', () => {
    const b = builder();
    let t = b.queue(T0, [50_000, 28_000]);
    t = b.session(t, [null, null]) + 2 * MIN;
    b.queue(t, [12_000, 0]);
    const { verdicts, events } = play(b.obs);
    expect(verdicts).toEqual(['Full', 'Limited', 'Unknown', 'Limited', 'Limited']);
    expect(events[2]?.session).toMatchObject({ lowestOfferedW: null, meanOfferedW: null, chain: 0 });
  });

  it('nothing is judged before the first Power.Offered reading: no reference yet', () => {
    const b = builder();
    b.session(T0, [null]);
    expect(play(b.obs).events[0]?.session).toMatchObject({ supply: 'Unknown', referenceW: null });
  });

  it('a transaction end it never saw start still gets one summary: Unknown, with its end as evidence', () => {
    const b = builder();
    const t = b.queue(T0, [50_000, 28_000, 12_000]);
    b.push({ at: at(t), kind: 'TransactionEnded', transactionRef: 'CP/unseen', evseId: 2 });
    b.queue(t + MIN, [0]);
    const { events } = play(b.obs);
    expect(events[3]?.session).toMatchObject({
      transactionRef: 'CP/unseen',
      supply: 'Unknown',
      startedAt: null,
      chain: 0,
      evidence: [events[3]?.session.sourceSeq],
    });
    // A session ran between them at an offer nobody saw, so the fall can't run through it: the
    // next session starts a new chain, and a lone 0 W session is Limited, never Exhausted.
    expect(events[4]?.session).toMatchObject({ supply: 'Limited', chain: 1 });
  });

  it('a reading with no transaction joins its EVSE’s only open transaction, and no other', () => {
    const b = builder();
    b.push({ at: at(T0), kind: 'TransactionStarted', transactionRef: 'CP/a', evseId: 1 });
    b.push({
      at: at(T0 + MIN),
      kind: 'Sampled',
      transactionRef: null,
      evseId: 1,
      offeredW: 50_000,
      drawnW: 0,
    });
    b.push({
      at: at(T0 + 2 * MIN),
      kind: 'Sampled',
      transactionRef: null,
      evseId: 2,
      offeredW: 9_000,
      drawnW: 0,
    });
    b.push({ at: at(T0 + 3 * MIN), kind: 'TransactionEnded', transactionRef: 'CP/a', evseId: 1 });
    expect(play(b.obs).events[0]?.session).toMatchObject({ supply: 'Full', lowestOfferedW: 50_000 });
  });

  it('a transaction its charger lost (no end, no reading for two days) is dropped', () => {
    const b = builder();
    b.push({ at: at(T0), kind: 'TransactionStarted', transactionRef: 'CP/lost', evseId: 1 });
    b.push({
      at: at(T0 + MIN),
      kind: 'Sampled',
      transactionRef: 'CP/lost',
      evseId: 1,
      offeredW: 50_000,
      drawnW: 0,
    });
    const kept = play(b.obs);
    b.push({ at: at(T0 + MIN + p.openTimeoutMs), kind: 'TimeAdvanced' });
    expect(play(b.obs.slice(-1), kept.state).state.open).toHaveLength(1);
    b.push({ at: at(T0 + MIN + p.openTimeoutMs + 1), kind: 'TimeAdvanced' });
    const { state } = play(b.obs);
    expect(state.open).toEqual([]);
  });
});

// ── properties ────────────────────────────────────────────────────────────────

/** Random station days: queues and lone sessions, offers anywhere from nothing to the rating. */
const histories = fc
  .array(
    fc.record({
      gapMin: fc.integer({ min: 1, max: 40 }),
      offers: fc.array(fc.option(fc.integer({ min: 0, max: 50_000 }), { nil: null, freq: 8 }), {
        minLength: 0,
        maxLength: 6,
      }),
      evse: fc.integer({ min: 1, max: 2 }),
    }),
    { minLength: 1, maxLength: 25 },
  )
  .map((sessions) => {
    const b = builder();
    let t = T0;
    for (const s of sessions) t = b.session(t, s.offers, { evse: s.evse }) + s.gapMin * MIN;
    return b.obs;
  });

describe('StationPower properties', () => {
  it('every transaction end gets exactly one summary, with evidence at or before it', async () => {
    await fc.assert(
      fc.property(histories, (obs) => {
        const { events } = play(obs);
        const ends = obs.filter((o) => o.kind === 'TransactionEnded');
        expect(events.map((e) => e.session.sourceSeq)).toEqual(ends.map((o) => o.seq));
        expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
        for (const e of events) {
          expect(e.session.evidence.length).toBeGreaterThan(0);
          expect(Math.max(...e.session.evidence)).toBeLessThanOrEqual(e.session.sourceSeq);
        }
      }),
    );
  });

  it('the reference is the most offered so far, and no offer exceeds it', async () => {
    await fc.assert(
      fc.property(histories, (obs) => {
        let most: number | null = null;
        let s = emptyStationPower('CP' as ChargerId);
        for (const o of obs) {
          const r = applyPowerObservation(s, o, p);
          s = r.state;
          if (o.kind === 'Sampled' && o.offeredW !== null) most = Math.max(most ?? 0, o.offeredW);
          expect(s.referenceW).toBe(most);
          for (const e of r.events)
            if (e.session.lowestOfferedW !== null)
              expect(e.session.lowestOfferedW).toBeLessThanOrEqual(e.session.referenceW ?? 0);
        }
      }),
    );
  });

  it('redelivery changes nothing: replaying any earlier observations emits the same summaries', async () => {
    await fc.assert(
      fc.property(histories, fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 6 }), (obs, replays) => {
        const once = play(obs);
        const withReplays: PowerObservation[] = [];
        obs.forEach((o, i) => {
          withReplays.push(o);
          for (const [at, len] of replays)
            if (at % obs.length === i) withReplays.push(...obs.slice(Math.max(0, i - (len % 8)), i + 1));
        });
        const replayed = play(withReplays);
        expect(replayed.events).toEqual(once.events);
        expect(replayed.state).toEqual(once.state);
      }),
    );
  });

  it('a verdict never depends on what came after it: a prefix gives the same summaries', async () => {
    await fc.assert(
      fc.property(histories, fc.nat(), (obs, cut) => {
        const k = cut % (obs.length + 1);
        expect(play(obs.slice(0, k)).events).toEqual(
          play(obs).events.filter((e) => e.session.sourceSeq <= k),
        );
      }),
    );
  });

  it('keeps its state bounded: at most maxChain links', async () => {
    await fc.assert(
      fc.property(histories, (obs) => {
        expect(play(obs).state.chain.length).toBeLessThanOrEqual(p.maxChain);
      }),
    );
  });
});
