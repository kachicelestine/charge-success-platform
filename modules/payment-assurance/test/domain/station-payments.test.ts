import { beforeEach, describe, expect, it } from 'vitest';
import { totals } from '../../src/domain/hold.ts';
import { nextCheckAt } from '../../src/domain/station-payments.ts';
import {
  answers,
  at,
  attempt,
  capture,
  FLUSH,
  fact,
  hold,
  increase,
  MIN,
  P,
  refund,
  release,
  resetIds,
  resetSeqs,
  run,
  SEC,
  session,
  tick,
} from '../support.ts';

beforeEach(() => {
  resetIds();
  resetSeqs();
});

/** A driver who tapped, charged 40 minutes and was billed right: decided successful 2 minutes in. */
const cleanCharge = (ref = 'pay-1', token = 'tk_a') => [
  hold(ref, 0, 5_000, token),
  attempt({ id: 'a1', token, sessionId: 's1', startedMs: 10 * SEC, status: 'Open' }),
  attempt({
    id: 'a1',
    token,
    sessionId: 's1',
    startedMs: 10 * SEC,
    decidedMs: 2 * MIN,
    status: 'Succeeded',
    energyWh: 400,
  }),
  session('s1', 'a1', 30 * SEC, null, 400),
  session('s1', 'a1', 30 * SEC, 40 * MIN, 20_000),
  capture(ref, 41 * MIN, 3_120),
  release(ref, 41 * MIN, 1_880),
];

/** A driver who tapped and got nothing: a power module that delivered 0 Wh, failed at 4 minutes. */
const failedCharge = (token = 'tk_b') => [
  hold('pay-2', 0, 5_000, token),
  attempt({ id: 'a2', token, sessionId: 's2', startedMs: 10 * SEC, status: 'Open' }),
  session('s2', 'a2', 30 * SEC, null, 0),
  session('s2', 'a2', 30 * SEC, 4 * MIN, 0),
  attempt({
    id: 'a2',
    token,
    sessionId: 's2',
    startedMs: 10 * SEC,
    decidedMs: 4 * MIN,
    status: 'Failed',
    reason: 'NoEnergyDelivered',
  }),
];

describe('a clean charge', () => {
  it('captured and released after the session ended: no finding, even long after it was decided', () => {
    const { events, state } = run([...cleanCharge(), tick(3 * 60 * MIN), FLUSH]);
    expect(events).toEqual([]);
    expect(state.findings).toEqual([]);
    expect(state.holds[0]?.checkedDeadline).toBe(at(55 * MIN));
  });

  it('a long session is not due until it ends: the success two minutes in is not the deadline', () => {
    // Decided at 2 min; the station clock passes 2 + 15 min while the car is still charging.
    const { events, state } = run(
      cleanCharge()
        .slice(0, 4)
        .concat([tick(30 * MIN)]),
    );
    expect(events).toEqual([]);
    expect(nextCheckAt(state, P)).toBeNull();
  });
});

describe('ChargedForFailedAttempt', () => {
  it('money captured for an attempt that delivered nothing: refund all of it', () => {
    const { events } = run([...failedCharge(), capture('pay-2', 5 * MIN, 5_000), tick(20 * MIN)]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'PaymentFindingRaised',
      seq: 1,
      finding: {
        kind: 'ChargedForFailedAttempt',
        status: 'Open',
        recommendation: { refund: 5_000, release: 0 },
        attempt: {
          attemptId: 'a2',
          matchedBy: 'token',
          status: 'Failed',
          failureReason: 'NoEnergyDelivered',
          energyWh: 0,
        },
        deadline: at(19 * MIN),
        revision: 1,
      },
    });
  });

  it('is resolved, not deleted, once the refund arrives', () => {
    const { events } = run([
      ...failedCharge(),
      capture('pay-2', 5 * MIN, 5_000),
      tick(20 * MIN),
      refund('pay-2', 2 * 60 * MIN, 5_000),
    ]);
    expect(events.map((e) => [e.type, e.finding.status, e.finding.revision])).toEqual([
      ['PaymentFindingRaised', 'Open', 1],
      ['PaymentFindingRevised', 'Resolved', 2],
    ]);
    expect(events[1]).toMatchObject({
      previous: { kind: 'ChargedForFailedAttempt', status: 'Open', revision: 1 },
    });
  });

  it('a failed attempt that delivered energy is billed, not flagged', () => {
    const inputs = [
      hold('pay-3', 0, 5_000, 'tk_c'),
      attempt({ id: 'a3', token: 'tk_c', sessionId: 's3', startedMs: 10 * SEC, status: 'Open' }),
      session('s3', 'a3', 30 * SEC, 90 * SEC, 150),
      attempt({
        id: 'a3',
        token: 'tk_c',
        sessionId: 's3',
        startedMs: 10 * SEC,
        decidedMs: 90 * SEC,
        status: 'Failed',
        reason: 'StoppedBeforeThreshold',
        energyWh: 150,
      }),
      capture('pay-3', 2 * MIN, 120),
      release('pay-3', 2 * MIN, 4_880),
      FLUSH,
    ];
    expect(run(inputs).events).toEqual([]);
  });

  it("reads the session's final energy, not the attempt's at its decision", () => {
    // Failed at the decision window with 0 Wh, but the session went on to deliver 2 kWh.
    const inputs = [
      hold('pay-4', 0, 5_000, 'tk_d'),
      attempt({
        id: 'a4',
        token: 'tk_d',
        sessionId: 's4',
        startedMs: 0,
        decidedMs: 15 * MIN,
        status: 'Failed',
        reason: 'DecisionWindowExpired',
      }),
      session('s4', 'a4', 0, 30 * MIN, 2_000),
      capture('pay-4', 31 * MIN, 600),
      release('pay-4', 31 * MIN, 4_400),
      FLUSH,
    ];
    expect(run(inputs).events).toEqual([]);
  });
});

describe('StaleHold', () => {
  it('money still held at the deadline: release it', () => {
    const { events } = run([...failedCharge(), tick(19 * MIN)]);
    expect(events).toHaveLength(1);
    expect(events[0]?.finding).toMatchObject({
      kind: 'StaleHold',
      status: 'Open',
      recommendation: { refund: 0, release: 5_000 },
    });
  });

  it('released before the deadline: nothing, whenever the check runs', () => {
    const inputs = [...failedCharge(), release('pay-2', 10 * MIN, 5_000)];
    expect(run([...inputs, tick(19 * MIN)]).events).toEqual([]);
    expect(run([...inputs, tick(5 * 24 * 60 * MIN)]).events).toEqual([]);
  });

  it('a release dated before the deadline that arrives after the check withdraws the finding', () => {
    const { events } = run([...failedCharge(), tick(19 * MIN), release('pay-2', 10 * MIN, 5_000)]);
    expect(events.map((e) => [e.finding.kind, e.finding.status])).toEqual([
      ['StaleHold', 'Open'],
      ['StaleHold', 'Withdrawn'],
    ]);
    // The withdrawal shows the hold as it is now, and the release that withdrew it.
    expect(events[1]?.finding).toMatchObject({
      hold: { authorised: 5_000, captured: 0, released: 5_000, refunded: 0, open: 0 },
      recommendation: { refund: 0, release: 0 },
      evidence: { paymentEventIds: ['ev-1', 'ev-2'] },
    });
  });

  it('released after the deadline: resolved', () => {
    const { events } = run([...failedCharge(), tick(19 * MIN), release('pay-2', 3 * 60 * MIN, 5_000)]);
    expect(events.map((e) => [e.finding.kind, e.finding.status])).toEqual([
      ['StaleHold', 'Open'],
      ['StaleHold', 'Resolved'],
    ]);
  });

  it('not checked before the deadline', () => {
    expect(run([...failedCharge(), tick(18 * MIN + 59 * SEC)]).events).toEqual([]);
  });
});

describe('DoubleHold', () => {
  it('a second tap the charger never saw matches by EVSE and time, and is the extra hold', () => {
    const inputs = [
      ...cleanCharge(),
      hold('pay-9', 20 * SEC, 5_000, 'tk_other'), // no attempt has this token: matched by EVSE 1, active
      tick(60 * MIN),
    ];
    const { events } = run(inputs);
    expect(events).toHaveLength(1);
    expect(events[0]?.finding).toMatchObject({
      paymentRef: 'pay-9',
      kind: 'DoubleHold',
      status: 'Open',
      recommendation: { refund: 0, release: 5_000 },
      attempt: { attemptId: 'a1', matchedBy: 'evse-time' },
    });
  });

  it('the extra hold captured too: refund it and release nothing', () => {
    const { events } = run([
      ...cleanCharge(),
      hold('pay-9', 20 * SEC, 5_000),
      capture('pay-9', 41 * MIN, 3_120),
      release('pay-9', 41 * MIN, 1_880),
      tick(60 * MIN),
    ]);
    expect(events[0]?.finding).toMatchObject({
      kind: 'DoubleHold',
      recommendation: { refund: 3_120, release: 0 },
    });
  });

  it('a hold placed after the first one ended is no double hold', () => {
    const inputs = [
      hold('pay-1', 0, 5_000, 'tk_a'),
      release('pay-1', 30 * SEC, 5_000), // declined at the charger, released at once
      hold('pay-2', 40 * SEC, 5_000, 'tk_a'),
      attempt({
        id: 'a1',
        token: 'tk_a',
        startedMs: 45 * SEC,
        decidedMs: 3 * MIN,
        status: 'Failed',
        reason: 'NoTransaction',
      }),
      release('pay-2', 4 * MIN, 5_000),
      FLUSH,
    ];
    expect(run(inputs).events).toEqual([]);
  });
});

describe('CaptureExceedsHold', () => {
  it('captured above everything authorised: refund the excess', () => {
    const inputs = [...cleanCharge().slice(0, 5), capture('pay-1', 41 * MIN, 6_500), tick(60 * MIN)];
    expect(run(inputs).events[0]?.finding).toMatchObject({
      kind: 'CaptureExceedsHold',
      recommendation: { refund: 1_500, release: 0 },
      hold: { authorised: 5_000, captured: 6_500, open: 0 },
    });
  });

  it('an incremental authorisation covers it', () => {
    const inputs = [
      ...cleanCharge().slice(0, 5),
      increase('pay-1', 30 * MIN, 2_000),
      capture('pay-1', 41 * MIN, 6_500),
      release('pay-1', 41 * MIN, 500),
      FLUSH,
    ];
    expect(run(inputs).events).toEqual([]);
  });

  it('an increase that arrives after the check withdraws the finding', () => {
    const inputs = [
      ...cleanCharge().slice(0, 5),
      capture('pay-1', 41 * MIN, 6_500),
      tick(60 * MIN),
      increase('pay-1', 30 * MIN, 2_000),
      release('pay-1', 41 * MIN, 500),
    ];
    // After the increase 500 is still open until the release, dated before the deadline, arrives.
    const { events, state } = run(inputs);
    expect(events.map((e) => [e.finding.kind, e.finding.status])).toEqual([
      ['CaptureExceedsHold', 'Open'],
      ['StaleHold', 'Open'],
      ['StaleHold', 'Withdrawn'],
    ]);
    expect(answers(state)).toEqual({});
  });
});

describe('matching', () => {
  it('a hold that arrives before its attempt is matched when the attempt arrives', () => {
    const inputs = [
      hold('pay-2', 0, 5_000, 'tk_b'),
      capture('pay-2', 5 * MIN, 5_000),
      ...failedCharge().slice(1),
      tick(20 * MIN),
    ];
    expect(run(inputs).events[0]?.finding).toMatchObject({
      kind: 'ChargedForFailedAttempt',
      attempt: { attemptId: 'a2' },
    });
  });

  it("an unmatched hold waits the orphan window, then gets the checks that don't need an attempt", () => {
    const inputs = [hold('pay-7', 0, 5_000, 'tk_nobody', 3), tick(59 * MIN)];
    expect(run(inputs).events).toEqual([]);
    const { events } = run([...inputs, tick(60 * MIN)]);
    expect(events[0]?.finding).toMatchObject({
      kind: 'StaleHold',
      attempt: { attemptId: null, matchedBy: 'none', status: null },
    });
  });

  it('an unmatched capture is not judged; the attempt arriving later claims the hold', () => {
    const late = [
      attempt({
        id: 'a7',
        token: 'tk_x',
        sessionId: null,
        startedMs: 30 * SEC,
        decidedMs: 3 * MIN,
        status: 'Failed',
        reason: 'NoTransaction',
      }),
    ];
    const { events } = run([
      hold('pay-7', 0, 5_000, 'tk_x'),
      capture('pay-7', MIN, 5_000),
      tick(60 * MIN),
      ...late,
    ]);
    expect(events.map((e) => [e.type, e.finding.kind, e.finding.attempt.matchedBy])).toEqual([
      ['PaymentFindingRaised', 'ChargedForFailedAttempt', 'token'],
    ]);
  });

  it('a token outside the match window falls back to EVSE and time, and a hold elsewhere matches nothing', () => {
    const a = attempt({
      id: 'a1',
      token: 'tk_a',
      startedMs: 30 * MIN,
      decidedMs: 33 * MIN,
      status: 'Failed',
      reason: 'NoTransaction',
    });
    const far = run([a, hold('pay-1', 0, 5_000, 'tk_a', 2), FLUSH]);
    expect(far.state.findings[0]?.attempt.matchedBy).toBe('none');
  });
});

describe('idempotency and time', () => {
  it('a duplicate fact changes nothing', () => {
    const captured = capture('pay-2', 5 * MIN, 5_000);
    const once = run([...failedCharge(), captured]);
    const dup = run([captured], once.state);
    expect(dup.state).toBe(once.state);
  });

  it('a replayed attempt or session seq changes nothing', () => {
    const once = run(failedCharge());
    const old = attempt({ id: 'a2', startedMs: 0, status: 'Open' });
    const oldSession = session('s2', 'a2', 0, null, 0);
    if (old.kind !== 'Attempt' || oldSession.kind !== 'Session') throw new Error('unexpected input');
    const replay = run(
      [
        { ...old, seq: 1 },
        { ...oldSession, seq: 2 },
      ],
      once.state,
    );
    expect(replay.state).toBe(once.state);
  });

  it('a flush checks everything whose deadline is known, but never a charge still running', () => {
    const { events } = run([...failedCharge(), ...cleanCharge().slice(0, 4), FLUSH]);
    expect(events.map((e) => e.finding.paymentRef)).toEqual(['pay-2']);
  });

  it('a tick moves only the clock that decides what is due, never the one that prunes', () => {
    const { state } = run([...failedCharge(), tick(30 * 24 * 60 * MIN)]);
    expect(state.watermark).toBe(at(4 * MIN));
    expect(state.holds).toHaveLength(1);
  });

  it('nextCheckAt is the earliest deadline still to check', () => {
    const { state } = run(failedCharge());
    expect(nextCheckAt(state, P)).toBe(at(19 * MIN));
    expect(nextCheckAt(run([tick(19 * MIN)], state).state, P)).toBeNull();
  });
});

describe('retention', () => {
  it('prunes settled holds a week behind the clock, and counts a fact for one as late', () => {
    const week = 7 * 24 * 60 * MIN;
    // A driver a week on moves both clocks: pruning waits for the slower of the two (spec §8).
    const { state } = run([
      ...cleanCharge(),
      hold('pay-x', week + 2 * 60 * MIN, 5_000, 'tk_z', 2),
      attempt({ id: 'a-x', token: 'tk_z', evseId: 2, startedMs: week + 2 * 60 * MIN, status: 'Open' }),
    ]);
    expect(state.holds.map((h) => h.paymentRef)).toEqual(['pay-x']);
    expect(state.attempts.map((a) => a.attemptId)).toEqual(['a-x']);
    const late = run([capture('pay-1', 41 * MIN, 1)], state);
    expect(late.state.lateFacts).toBe(1);
    expect(late.events).toEqual([]);
  });

  it('keeps a hold with an open finding past the retention, up to the cap', () => {
    const day = 24 * 60 * MIN;
    const { state } = run([...failedCharge(), tick(20 * MIN), hold('pay-x', 8 * day, 5_000, 'tk_z', 2)]);
    expect(state.holds.map((h) => h.paymentRef)).toEqual(['pay-2', 'pay-x']);
    const capped = run([hold('pay-y', 31 * day, 5_000, 'tk_y', 2)], state);
    // pay-2 is past the 30-day cap; pay-x, unmatched, now has an open StaleHold and stays.
    expect(capped.state.holds.map((h) => h.paymentRef)).toEqual(['pay-x', 'pay-y']);
  });
});

describe('money', () => {
  it('a fact in another currency is evidence, not money', () => {
    const inputs = [
      ...failedCharge(),
      fact('Captured', 'pay-2', 5 * MIN, 9_999, { currency: 'EUR' as never }),
      release('pay-2', 6 * MIN, 5_000),
      FLUSH,
    ];
    const { state } = run(inputs);
    expect(state.findings).toEqual([]);
    const h = state.holds[0];
    expect(h && totals(h)).toMatchObject({ currency: 'GBP', captured: 0, released: 5_000, open: 0 });
  });
});
