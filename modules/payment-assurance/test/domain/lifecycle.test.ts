import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyInputs,
  clockOf,
  emptyStationPayments,
  nextCheckAt,
  type StationPayments,
} from '../../src/domain/station-payments.ts';
import {
  answers,
  at,
  attempt,
  CP,
  capture,
  FLUSH,
  hold,
  MIN,
  P,
  release,
  resetIds,
  resetSeqs,
  run,
  SEC,
  session,
  tick,
} from '../support.ts';

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let clocks = 0;
/** An attempt on an EVSE no hold uses: it only moves the station's charging clock. */
const clockAt = (ms: number) =>
  attempt({ id: `clock-${++clocks}`, evseId: 9, startedMs: ms, decidedMs: ms, status: 'Failed' });

let others = 0;
/**
 * Another driver at the station: an attempt, and a card hold of no money on it, so both of the
 * station's clocks move. Pruning waits for the slower (spec §8).
 */
const driverAt = (ms: number) => {
  const token = `tk-other-${++others}`;
  return [
    attempt({ id: `other-${others}`, token, evseId: 9, startedMs: ms, decidedMs: ms, status: 'Failed' }),
    hold(`other-${others}`, ms, 0, token, 9),
  ];
};
/** Payment references, leaving out the other drivers'. */
const mine = (refs: readonly string[]) => refs.filter((r) => !r.startsWith('other-'));
const refsOf = (s: StationPayments) => mine(s.holds.map((h) => h.paymentRef));

beforeEach(() => {
  resetIds();
  resetSeqs();
  clocks = 0;
  others = 0;
});

describe("the station's clocks", () => {
  it('a new station holds nothing and has seen nothing', () => {
    expect(emptyStationPayments(CP)).toEqual({
      chargerId: CP,
      version: 0,
      lastAttemptSeq: 0,
      lastSessionSeq: 0,
      watermark: null,
      paymentsClock: null,
      chargingClock: null,
      tickedTo: null,
      prunedBefore: null,
      cappedBefore: null,
      attempts: [],
      sessions: [],
      holds: [],
      findings: [],
      retired: [],
      lateFacts: 0,
      refusedFacts: 0,
      eventCount: 0,
    });
  });

  it('the event-time clock never moves back for a late fact', () => {
    const { state } = run([hold('pay-1', HOUR, 5_000, null, 7), hold('pay-2', 10 * MIN, 5_000, null, 8)]);
    expect(clockOf(state)).toBe(at(HOUR));
  });

  it('a tick never moves back, and a repeated one changes nothing', () => {
    const { state } = run([hold('pay-1', 0, 5_000, null, 7), tick(2 * HOUR)]);
    expect(state.tickedTo).toBe(at(2 * HOUR));
    for (const t of [HOUR, 2 * HOUR]) {
      const r = applyInputs(state, [tick(t)], P);
      expect(r.state).toBe(state);
      expect(r.events).toEqual([]);
    }
  });

  it('a tick on a station that has seen nothing prunes nothing', () => {
    const r = applyInputs(emptyStationPayments(CP), [tick(0)], P);
    expect(r.state.tickedTo).toBe(at(0));
    expect(r.state.prunedBefore).toBeNull();
  });
});

describe('replays, batches and order', () => {
  it('a batch of nothing but replays returns the very same state and no events', () => {
    const inputs = [
      hold('pay-1', 0, 5_000, 'tk'),
      attempt({
        id: 'a1',
        token: 'tk',
        sessionId: 's1',
        startedMs: 10 * SEC,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000),
      capture('pay-1', 41 * MIN, 5_000),
    ];
    const { state } = run(inputs);
    const r = applyInputs(state, inputs, P);
    expect(r.state).toBe(state);
    expect(r.events).toEqual([]);
  });

  it('a flush in a batch with other inputs still flushes', () => {
    const r = applyInputs(emptyStationPayments(CP), [hold('pay-1', 0, 5_000, null, 7), FLUSH], P);
    expect(r.events.map((e) => [e.type, e.finding.kind])).toEqual([['PaymentFindingRaised', 'StaleHold']]);
  });

  it('findings come out in the order their holds were placed, numbered on from the last', () => {
    const first = applyInputs(
      emptyStationPayments(CP),
      [hold('pay-a', 5 * MIN, 5_000, null, 8), hold('pay-b', 0, 5_000, null, 7), tick(2 * HOUR)],
      P,
    );
    expect(first.events.map((e) => [e.seq, e.finding.paymentRef])).toEqual([
      [1, 'pay-b'],
      [2, 'pay-a'],
    ]);
    expect(first.state.findings.map((f) => f.paymentRef)).toEqual(['pay-a', 'pay-b']);
    const second = applyInputs(
      first.state,
      [release('pay-a', 30 * MIN, 5_000), release('pay-b', 30 * MIN, 5_000)],
      P,
    );
    expect(second.events.map((e) => [e.seq, e.finding.paymentRef, e.finding.status])).toEqual([
      [3, 'pay-b', 'Withdrawn'],
      [4, 'pay-a', 'Withdrawn'],
    ]);
    expect(second.state.eventCount).toBe(4);
  });

  it('two holds placed at the same instant on one attempt: the higher payment reference is the second', () => {
    const { state } = run([
      hold('pay-b', 0, 5_000, 'tk'),
      hold('pay-a', 0, 5_000, 'tk'),
      attempt({
        id: 'a1',
        token: 'tk',
        sessionId: 's1',
        startedMs: 10 * SEC,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000),
      capture('pay-a', 41 * MIN, 3_000),
      release('pay-a', 41 * MIN, 2_000),
      release('pay-b', 41 * MIN, 5_000),
      FLUSH,
    ]);
    expect(state.findings.map((f) => [f.paymentRef, f.kind, f.status])).toEqual([
      ['pay-b', 'DoubleHold', 'Resolved'],
    ]);
  });
});

describe('when a hold is due', () => {
  it('waits while its attempt names a session not heard of yet, even on a flush', () => {
    const waiting = run([
      hold('pay-1', 0, 5_000, 'tk'),
      attempt({
        id: 'a1',
        token: 'tk',
        sessionId: 's1',
        startedMs: 10 * SEC,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      capture('pay-1', 41 * MIN, 3_000),
      tick(5 * HOUR),
      FLUSH,
    ]);
    expect(waiting.events).toEqual([]);
    expect(nextCheckAt(waiting.state, P)).toBeNull();
    const ended = run([session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000)], waiting.state);
    expect(ended.events.map((e) => [e.finding.kind, e.finding.status, e.finding.deadline])).toEqual([
      ['StaleHold', 'Open', at(55 * MIN)],
    ]);
  });

  it('the next check is the earliest deadline among unchecked holds, skipping holds still waiting', () => {
    const { state } = run([
      hold('pay-2', 10 * MIN, 5_000, null, 8),
      hold('pay-1', 0, 5_000, null, 7),
      hold('pay-w', 0, 5_000, 'tk', 1),
      attempt({ id: 'a1', token: 'tk', evseId: 1, startedMs: 10 * SEC, status: 'Open' }),
    ]);
    expect(nextCheckAt(state, P)).toBe(at(60 * MIN));
    const later = run([tick(65 * MIN)], state).state;
    expect(nextCheckAt(later, P)).toBe(at(70 * MIN));
    const reversed = run([hold('pay-1', 0, 5_000, null, 7), hold('pay-2', 10 * MIN, 5_000, null, 8)]).state;
    expect(nextCheckAt(reversed, P)).toBe(at(60 * MIN));
  });
});

describe('what the aggregate keeps', () => {
  it('prunes when the horizon or the hard cap has moved an hour of event time', () => {
    const a = run([hold('pay-1', 0, 5_000, null, 7), ...driverAt(0)]);
    expect(a.state.prunedBefore).toBe(at(-7 * DAY));
    const b = run(driverAt(59 * MIN), a.state);
    expect([b.state.prunedBefore, b.state.cappedBefore]).toEqual([at(-7 * DAY), at(-30 * DAY)]);
    // The attempt at an hour moves the cap a step, so the prune runs, and the horizon goes as far as
    // the payments clock (still at 59 minutes) lets it. The hold that follows moves neither a step.
    const c = run(driverAt(HOUR), b.state);
    expect([c.state.prunedBefore, c.state.cappedBefore]).toEqual([
      at(59 * MIN - 7 * DAY),
      at(HOUR - 30 * DAY),
    ]);
    // An hour after that, the horizon steps on its own, before the cap does.
    const d = run(driverAt(2 * HOUR - MIN), c.state);
    expect([d.state.prunedBefore, d.state.cappedBefore]).toEqual([
      at(2 * HOUR - MIN - 7 * DAY),
      at(2 * HOUR - MIN - 30 * DAY),
    ]);
  });

  it('a fact for a new hold dated exactly at the prune horizon counts; one before it is late', () => {
    const { state } = run([hold('pay-0', 8 * DAY, 5_000, null, 7), ...driverAt(8 * DAY)]);
    expect(state.prunedBefore).toBe(at(DAY));
    const onTime = run([hold('pay-1', DAY, 5_000, null, 8)], state).state;
    expect(refsOf(onTime)).toEqual(['pay-0', 'pay-1']);
    expect(onTime.lateFacts).toBe(0);
    const late = run([hold('pay-2', DAY - 1, 5_000, null, 8)], state).state;
    expect(refsOf(late)).toEqual(['pay-0']);
    expect(late.lateFacts).toBe(1);
  });

  it('a settled hold stays 7 days after its last fact, then leaves with its finding', () => {
    const resolved = run([
      hold('pay-1', 0, 5_000, null, 7),
      tick(2 * HOUR),
      release('pay-1', 90 * MIN, 5_000),
    ]);
    expect(resolved.state.findings.map((f) => [f.paymentRef, f.status])).toEqual([['pay-1', 'Resolved']]);
    const kept = run(driverAt(90 * MIN + 7 * DAY), resolved.state).state;
    expect(refsOf(kept)).toEqual(['pay-1']);
    const gone = run(driverAt(90 * MIN + 7 * DAY + HOUR), kept).state;
    expect(refsOf(gone)).toEqual([]);
    expect(gone.findings).toEqual([]);
  });

  it('a hold with an Open finding stays 30 days from its placing, with its attempt and session', () => {
    const open = run([
      hold('pay-1', 0, 5_000, 'tk', 2),
      attempt({
        id: 'a1',
        token: 'tk',
        evseId: 2,
        sessionId: 's1',
        startedMs: 10 * SEC,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000),
      capture('pay-1', 41 * MIN, 3_000),
      FLUSH,
    ]);
    expect(open.state.findings.map((f) => [f.kind, f.status])).toEqual([['StaleHold', 'Open']]);
    const day30 = run([clockAt(30 * DAY)], open.state).state;
    expect(day30.holds.map((h) => h.paymentRef)).toEqual(['pay-1']);
    expect(day30.attempts.map((a) => a.attemptId)).toContain('a1');
    expect(day30.sessions.map((s) => s.sessionId)).toEqual(['s1']);
    const after = run([clockAt(30 * DAY + HOUR)], day30).state;
    expect(after.holds).toEqual([]);
    expect(after.findings).toEqual([]);
    expect(after.attempts.map((a) => a.attemptId)).not.toContain('a1');
  });

  it('keeps an attempt still open however old, and an unmatched one while a late hold could match it', () => {
    const horizon = DAY; // the clock reaches 8 days; retention is 7
    const { state } = run([
      attempt({ id: 'a-open', evseId: 3, startedMs: 0, status: 'Open' }),
      attempt({
        id: 'a-edge',
        evseId: 4,
        startedMs: horizon - 10 * MIN,
        decidedMs: horizon - 10 * MIN,
        status: 'Failed',
      }),
      attempt({
        id: 'a-old',
        evseId: 5,
        startedMs: horizon - 10 * MIN - 1,
        decidedMs: horizon - 10 * MIN - 1,
        status: 'Failed',
      }),
      clockAt(8 * DAY),
    ]);
    const ids = state.attempts.map((a) => a.attemptId);
    expect(ids).toContain('a-open');
    expect(ids).toContain('a-edge');
    expect(ids).not.toContain('a-old');
    const month = run([clockAt(31 * DAY)], state).state;
    expect(month.attempts.map((a) => a.attemptId)).toContain('a-open');
  });

  it('keeps a decided attempt whose session never arrives up to the cap, as if still charging', () => {
    const lost = attempt({
      id: 'a-lost',
      evseId: 3,
      sessionId: 's-never',
      startedMs: 0,
      decidedMs: 2 * MIN,
      status: 'Succeeded',
      energyWh: 400,
    });
    const week = run([lost, clockAt(8 * DAY)]).state;
    expect(week.attempts.map((a) => a.attemptId)).toContain('a-lost');
    const month = run([clockAt(30 * DAY + HOUR)], week).state;
    expect(month.attempts.map((a) => a.attemptId)).not.toContain('a-lost');
  });

  it('a hold whose deadline is unknown again leaves with its facts: an open attempt holds nothing', () => {
    const { state } = run([
      hold('pay-1', 0, 5_000, 'tk', 5),
      release('pay-1', 30 * MIN, 5_000), // released before its orphan deadline: clean
      tick(HOUR),
      attempt({ id: 'a1', token: 'tk', evseId: 5, startedMs: 10 * SEC, status: 'Open' }),
      ...driverAt(8 * DAY),
    ]);
    expect(state.findings).toEqual([]);
    expect(refsOf(state)).toEqual([]);
    expect(state.attempts.map((a) => a.attemptId)).toContain('a1');
  });

  it('keeps a session by when it ended, not when it started', () => {
    const horizon = 12 * HOUR; // the clock reaches 7 days and 12 hours
    const { state } = run([
      attempt({
        id: 'a-depot',
        evseId: 3,
        sessionId: 's-depot',
        startedMs: 0,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session('s-depot', 'a-depot', 0, 13 * HOUR, 60_000),
      session('s-edge', 'a-x', horizon - HOUR, horizon, 1_000),
      session('s-old', 'a-y', horizon - HOUR, horizon - 1, 1_000),
      clockAt(7 * DAY + 12 * HOUR),
    ]);
    expect(state.attempts.map((a) => a.attemptId)).toContain('a-depot');
    expect(state.sessions.map((s) => s.sessionId).sort()).toEqual(['s-depot', 's-edge']);
  });

  it('keeps a decided attempt while its driver charged past the horizon, so a late hold still matches it', () => {
    const horizon = 12 * HOUR; // the clock reaches 7 days and 12 hours
    const depot = (id: string, evseId: number, endMs: number) => [
      attempt({
        id,
        evseId,
        sessionId: `s-${id}`,
        startedMs: 0,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session(`s-${id}`, id, 0, endMs, 60_000),
    ];
    const { state } = run([
      ...depot('a-depot', 3, 13 * HOUR),
      ...depot('a-edge', 5, horizon),
      ...depot('a-done', 4, horizon - 1),
      clockAt(7 * DAY + horizon),
    ]);
    expect(state.attempts.map((a) => a.attemptId)).toContain('a-depot');
    expect(state.attempts.map((a) => a.attemptId)).toContain('a-edge');
    expect(state.attempts.map((a) => a.attemptId)).not.toContain('a-done');
    // A hold placed at the horizon on that EVSE, its webhooks delivered together, belongs to the
    // depot charge and is due 15 minutes after it ended: settled a minute after, it is clean. Matched
    // to nothing it would be an hour-old unmatched hold, still open at 13 hours: a StaleHold.
    const late = applyInputs(
      state,
      [
        hold('pay-late', horizon, 5_000, null, 3),
        capture('pay-late', 13 * HOUR + MIN, 4_000),
        release('pay-late', 13 * HOUR + MIN, 1_000),
        FLUSH,
      ],
      P,
    );
    expect(late.events).toEqual([]);
  });

  it('a DoubleHold keeps the hold before it, so pruning never turns it into a StaleHold', () => {
    const { state } = run([
      hold('pay-1', 0, 5_000, 'tk', 2),
      hold('pay-2', 20 * SEC, 5_000, 'tk', 2),
      attempt({
        id: 'a1',
        token: 'tk',
        evseId: 2,
        sessionId: 's1',
        startedMs: 10 * SEC,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000),
      capture('pay-1', 41 * MIN, 3_000),
      release('pay-1', 41 * MIN, 2_000),
      FLUSH,
    ]);
    expect(state.findings.map((f) => [f.paymentRef, f.kind, f.status])).toEqual([
      ['pay-2', 'DoubleHold', 'Open'],
    ]);
    // A week on, the settled first hold would leave; the second, still open, is judged again.
    const later = run([clockAt(8 * DAY), clockAt(8 * DAY + HOUR)], state);
    expect(later.state.holds.map((h) => h.paymentRef)).toEqual(['pay-1', 'pay-2']);
    expect(later.events.filter((e) => e.finding.paymentRef === 'pay-2')).toEqual([]);
    // They leave together, at the cap.
    const capped = run([clockAt(30 * DAY + HOUR)], later.state).state;
    expect(capped.holds.map((h) => h.paymentRef)).toEqual([]);
  });

  it('keeps every hold placed before the latest kept one on an attempt, whatever order they arrived in', () => {
    const tk = (ref: string, ms: number) => hold(ref, ms, 5_000, 'tk', 2);
    const { state } = run([
      tk('pay-1', 0),
      tk('pay-4', 40 * SEC), // the latest, arrived before the second
      tk('pay-2', 20 * SEC),
      tk('pay-3', 30 * SEC),
      attempt({
        id: 'a1',
        token: 'tk',
        evseId: 2,
        sessionId: 's1',
        startedMs: 10 * SEC,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000),
      capture('pay-1', 41 * MIN, 3_000),
      release('pay-1', 41 * MIN, 2_000),
      release('pay-3', 41 * MIN, 5_000), // the third double hold was given back: Resolved
      FLUSH,
    ]);
    expect(state.findings.map((f) => [f.paymentRef, f.kind, f.status])).toEqual([
      ['pay-2', 'DoubleHold', 'Open'],
      ['pay-3', 'DoubleHold', 'Resolved'],
      ['pay-4', 'DoubleHold', 'Open'],
    ]);
    const later = run([clockAt(8 * DAY)], state).state;
    expect(later.holds.map((h) => h.paymentRef).sort()).toEqual(['pay-1', 'pay-2', 'pay-3', 'pay-4']);
  });

  it('gives the same answers whichever consumer lags the other by ten days', () => {
    // A driver the day before, so both clocks are known when one consumer falls behind. Built first:
    // attempts are numbered as they are built, and a lower number after a higher one is a replay.
    const before = driverAt(-DAY);
    // A double tap and a capture for a failed attempt, then ten days of other drivers.
    const doubleTap = [
      hold('pay-1', 0, 5_000, 'tk-a', 2),
      hold('pay-2', 20 * SEC, 5_000, 'tk-a', 2),
      attempt({
        id: 'a1',
        token: 'tk-a',
        evseId: 2,
        sessionId: 's1',
        startedMs: 10 * SEC,
        decidedMs: 2 * MIN,
        status: 'Succeeded',
        energyWh: 400,
      }),
      session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000),
      capture('pay-1', 41 * MIN, 3_000),
      release('pay-1', 41 * MIN, 2_000),
    ];
    const forNothing = [
      hold('pay-3', 2 * HOUR, 5_000, 'tk-b', 3),
      attempt({
        id: 'a3',
        token: 'tk-b',
        evseId: 3,
        sessionId: 's3',
        startedMs: 2 * HOUR + 10 * SEC,
        decidedMs: 2 * HOUR + 4 * MIN,
        status: 'Failed',
        reason: 'NoEnergyDelivered',
      }),
      session('s3', 'a3', 2 * HOUR + 30 * SEC, 2 * HOUR + 4 * MIN, 0),
      capture('pay-3', 2 * HOUR + 10 * MIN, 1_000),
      release('pay-3', 2 * HOUR + 10 * MIN, 4_000),
    ];
    const rest = [...driverAt(5 * DAY), ...driverAt(10 * DAY)];
    const inputs = [...doubleTap, ...forNothing, ...rest];
    const payments = inputs.filter((i) => i.kind === 'Payment');
    const charging = inputs.filter((i) => i.kind !== 'Payment');
    const inOrder = run([...before, ...inputs, FLUSH]).state;
    const attemptsLag = run([...before, ...payments, ...charging, FLUSH]).state;
    const paymentsLag = run([...before, ...charging, ...payments, FLUSH]).state;
    expect(mine(Object.keys(answers(inOrder)))).toEqual(['pay-2', 'pay-3']);
    expect(answers(inOrder)['pay-2']?.kind).toBe('DoubleHold');
    expect(answers(inOrder)['pay-3']?.kind).toBe('ChargedForFailedAttempt');
    expect(answers(attemptsLag)).toEqual(answers(inOrder));
    expect(answers(paymentsLag)).toEqual(answers(inOrder));
    expect([inOrder, attemptsLag, paymentsLag].map((x) => x.lateFacts)).toEqual([0, 0, 0]);
  });

  it('keeps holds up to the cap while the station has shown no attempt yet: their attempts may be on the way', () => {
    const { state } = run([
      hold('pay-1', 0, 5_000, null, 7),
      release('pay-1', 30 * MIN, 5_000),
      hold('pay-9', 8 * DAY, 5_000, null, 7),
    ]);
    expect(state.prunedBefore).toBe(at(8 * DAY - 30 * DAY));
    expect(refsOf(state)).toEqual(['pay-1', 'pay-9']);
    const capped = run([hold('pay-10', 30 * DAY + HOUR, 5_000, null, 7)], state).state;
    expect(refsOf(capped)).toEqual(['pay-9', 'pay-10']);
  });

  it('an input that stops holds pruning back no further than the cap', () => {
    const { state } = run([
      hold('pay-1', 0, 5_000, 'tk', 2),
      attempt({ id: 'a1', token: 'tk', evseId: 2, startedMs: 10 * SEC, decidedMs: MIN, status: 'Failed' }),
      release('pay-1', 30 * MIN, 5_000),
      clockAt(8 * DAY), // attempts go on; no card payment comes after the first
    ]);
    expect(refsOf(state)).toEqual(['pay-1']);
    expect(state.prunedBefore).toBe(at(30 * MIN - 7 * DAY)); // the payments clock, when the cap stepped
    const capped = run([clockAt(30 * DAY + HOUR)], state).state;
    expect(refsOf(capped)).toEqual([]);
    expect(capped.prunedBefore).toBe(at(HOUR));
  });

  it('the hard cap retires a hold 30 days on while a stopped input holds the horizon back', () => {
    const open = run([hold('pay-1', 0, 5_000, null, 7), ...driverAt(20 * DAY)]).state;
    expect(open.findings.map((f) => [f.paymentRef, f.kind, f.status])).toEqual([
      ['pay-1', 'StaleHold', 'Open'],
    ]);
    expect(open.prunedBefore).toBe(at(13 * DAY));
    // Card payments stop; attempts go on. The horizon stays at day 13 while the cap passes day 0.
    const capped = run([clockAt(30 * DAY + HOUR)], open).state;
    expect(capped.prunedBefore).toBe(at(13 * DAY));
    expect(capped.cappedBefore).toBe(at(HOUR));
    expect(refsOf(capped)).toEqual([]);
    expect(capped.findings.filter((f) => f.paymentRef === 'pay-1')).toEqual([]);
    // A release that comes after counts as late: it never revises a finding past the cap.
    const late = run([release('pay-1', 30 * DAY + 2 * HOUR, 5_000), FLUSH], capped);
    expect(late.state.lateFacts).toBe(1);
    expect(late.events).toEqual([]);
  });

  it("the horizon never moves back when a station's first card payment lags its attempts", () => {
    const attemptsOnly = run([clockAt(0), clockAt(20 * DAY)]).state;
    expect(attemptsOnly.prunedBefore).toBe(at(13 * DAY));
    // The first payment is dated day 14: the slower clock drops to it, the horizon does not.
    const paid = run([hold('pay-1', 14 * DAY, 5_000, null, 7)], attemptsOnly).state;
    expect(paid.prunedBefore).toBe(at(13 * DAY));
    // The cap steps a prune; the horizon still holds, so a hold dated before it is late.
    const capped = run([clockAt(30 * DAY + 2 * HOUR)], paid).state;
    expect(capped.cappedBefore).toBe(at(2 * HOUR));
    expect(capped.prunedBefore).toBe(at(13 * DAY));
    const late = run([hold('pay-2', 10 * DAY, 5_000, null, 7)], capped).state;
    expect(late.lateFacts).toBe(1);
    expect(refsOf(late)).toEqual(['pay-1']);
  });

  it('a retired hold never comes back: a fact for it counts as late until the tombstone expires', () => {
    const resolved = run([
      hold('pay-1', 0, 5_000, null, 7),
      tick(2 * HOUR),
      release('pay-1', 90 * MIN, 5_000),
    ]).state;
    const gone = run(driverAt(90 * MIN + 7 * DAY + HOUR), resolved).state;
    expect(refsOf(gone)).toEqual([]);
    expect(gone.retired).toEqual([{ paymentRef: 'pay-1', at: at(90 * MIN + 7 * DAY + HOUR) }]);
    // A capture dated after the horizon would have started a hold with no authorisation: a false
    // CaptureExceedsHold. It is late instead.
    const late = run([capture('pay-1', 90 * MIN + 7 * DAY + HOUR, 3_000), FLUSH], gone);
    expect(late.state.lateFacts).toBe(1);
    expect(refsOf(late.state)).toEqual([]);
    expect(late.events).toEqual([]);
    // Another reference still starts its own hold.
    const fresh = run([hold('pay-2', 90 * MIN + 7 * DAY + HOUR, 5_000, null, 7)], gone).state;
    expect(refsOf(fresh)).toEqual(['pay-2']);
    expect(fresh.lateFacts).toBe(0);
    // The tombstone outlives later prune steps, up to 30 days after it was written, and no longer.
    const retiredAt = 90 * MIN + 7 * DAY + HOUR;
    const month = run([...driverAt(retiredAt + 2 * HOUR), ...driverAt(retiredAt + 30 * DAY)], gone).state;
    expect(mine(month.retired.map((r) => r.paymentRef))).toEqual(['pay-1']);
    const expired = run(driverAt(retiredAt + 30 * DAY + HOUR), month).state;
    expect(mine(expired.retired.map((r) => r.paymentRef))).toEqual([]);
  });
});

describe('when a deadline moves', () => {
  it('a checked hold whose deadline moves later is due again, and the next check says when', () => {
    // Unmatched, the hold is checked an hour after it was placed; then its attempt arrives, the
    // driver still charging, and the session ends hours later.
    const orphan = run([hold('pay-1', 0, 5_000, 'tk', 2), tick(HOUR)]);
    expect(orphan.events.map((e) => [e.finding.kind, e.finding.attempt.matchedBy])).toEqual([
      ['StaleHold', 'none'],
    ]);
    expect(nextCheckAt(orphan.state, P)).toBeNull();
    const charging = run(
      [
        attempt({
          id: 'a1',
          token: 'tk',
          evseId: 2,
          sessionId: 's1',
          startedMs: 10 * SEC,
          decidedMs: 2 * MIN,
          status: 'Succeeded',
          energyWh: 400,
        }),
        session('s1', 'a1', 30 * SEC, 3 * HOUR, 30_000),
      ],
      orphan.state,
    );
    expect(nextCheckAt(charging.state, P)).toBe(at(3 * HOUR + 15 * MIN));
    const due = run([tick(3 * HOUR + 15 * MIN)], charging.state);
    expect(due.events.map((e) => [e.finding.kind, e.finding.attempt.matchedBy, e.finding.revision])).toEqual([
      ['StaleHold', 'token', 2],
    ]);
    expect(nextCheckAt(due.state, P)).toBeNull();
  });
});
