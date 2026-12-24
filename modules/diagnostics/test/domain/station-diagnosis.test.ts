import type { ChargerId, Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FailedAttempt } from '../../src/domain/attribution.ts';
import { ATTRIBUTION_POLICY_V1 } from '../../src/domain/attribution-policy.ts';
import type { EvidenceFact, Fact } from '../../src/domain/fact.ts';
import {
  applyInput,
  type DiagnosisInput,
  emptyStationDiagnosis,
  type NumberedEvent,
  type StationDiagnosis,
  windowOf,
} from '../../src/domain/station-diagnosis.ts';
import {
  at,
  attempt,
  booted,
  chargingState,
  ended,
  fault,
  MIN,
  resetSeq,
  SEC,
  started,
  status,
  tick,
} from '../support.ts';

const P = ATTRIBUTION_POLICY_V1;
const CP = 'CP-1' as ChargerId;
beforeEach(() => resetSeq());

const run = (inputs: readonly DiagnosisInput[], from: StationDiagnosis = emptyStationDiagnosis(CP)) => {
  let state = from;
  const events: NumberedEvent[] = [];
  for (const i of inputs) {
    const r = applyInput(state, i, P);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
};
const fact = (f: Fact): DiagnosisInput => ({ kind: 'Fact', fact: f });
let attemptSeq = 0;
const failed = (a: FailedAttempt, atMs = a.decidedAt - at(0)): DiagnosisInput => ({
  kind: 'Attempt',
  seq: ++attemptSeq,
  at: at(atMs),
  failed: a,
});
const latest = (events: readonly NumberedEvent[]) => {
  const by = new Map<string, NumberedEvent>();
  for (const e of events) by.set(e.failure.attempt.attemptId, e);
  return new Map([...by].map(([id, e]) => [id, [e.failure.attribution.domain, e.failure.attribution.rule]]));
};

describe("windowOf: the facts that belong to an attempt, and not the next driver's", () => {
  it("stops at the EVSE's next Available, but keeps its transaction's stop reason sent after a restart", () => {
    const facts = [
      status(0, 1, 'Occupied'),
      started(10 * SEC, 1, 'tx-a'),
      booted(60 * SEC, null),
      status(61 * SEC, 1, 'Available'),
      ended(62 * SEC, 'tx-a', 'PowerLoss'), // after the Available: kept, it is this attempt's
      status(70 * SEC, 1, 'Faulted', { errorCode: 'HighTemperature' }), // the next driver's: dropped
      status(30 * SEC, 2, 'Faulted', { errorCode: 'HighTemperature' }), // another EVSE: dropped
    ] as EvidenceFact[];
    const w = windowOf(facts, attempt('StationRebooted', { decidedMs: 60 * SEC }), P);
    expect(w.map((f) => f.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("binds a 1.6 stop with no EVSE by its transaction, never as the station's", () => {
    const facts = [
      started(10 * SEC, 2, 'tx-other'),
      ended(40 * SEC, 'tx-other', 'PowerLoss'), // another EVSE's transaction
      started(15 * SEC, 1, 'tx-mine'),
      ended(50 * SEC, 'tx-mine', 'EVDisconnected'),
    ] as EvidenceFact[];
    expect(windowOf(facts, attempt('StoppedBeforeThreshold'), P).map((f) => f.seq)).toEqual([3, 4]);
  });

  it("an attempt on EVSE 0 (a card refused before plug-in) sees only the station's facts", () => {
    const facts = [
      booted(5 * SEC, 'PowerUp'),
      status(10 * SEC, 1, 'Occupied'),
      started(12 * SEC, 1),
    ] as EvidenceFact[];
    expect(windowOf(facts, attempt('AuthorizationRejected', { evseId: 0 }), P).map((f) => f.seq)).toEqual([
      1,
    ]);
  });

  it('nothing before the attempt started, nothing after the post-decision window', () => {
    const facts = [
      status(-1 * SEC, 1, 'Faulted', { errorCode: 'HighTemperature' }),
      booted(60 * SEC + P.postDecisionMs + 1, 'Watchdog'),
    ] as EvidenceFact[];
    expect(windowOf(facts, attempt('StationRebooted'), P)).toEqual([]);
    // Its own transaction's facts too: a stop reason after the window is not this attempt's.
    const tx = [
      started(10 * SEC, 1, 'tx-1'),
      ended(60 * SEC + P.postDecisionMs + 1, 'tx-1', 'PowerLoss'),
    ] as EvidenceFact[];
    expect(windowOf(tx, attempt('StationRebooted'), P).map((f) => f.seq)).toEqual([3]);
  });

  it("a transaction started after the decision is the next driver's, even inside the post-decision window", () => {
    const facts = [
      status(0, 1, 'Occupied'),
      status(65 * SEC, 1, 'Available'),
      started(70 * SEC, 1, 'tx-next'),
      ended(90 * SEC, 'tx-next', 'PowerLoss'),
    ] as EvidenceFact[];
    expect(windowOf(facts, attempt('NoTransaction', { decidedMs: 60 * SEC }), P).map((f) => f.seq)).toEqual([
      1, 2,
    ]);
  });

  it('an Available before the decision does not close the window: only one at or after it does', () => {
    const facts = [
      status(10 * SEC, 1, 'Available'), // a status bounce while the attempt is still open
      status(30 * SEC, 1, 'Faulted', { errorCode: 'HighTemperature' }),
    ] as EvidenceFact[];
    expect(
      windowOf(facts, attempt('ConnectorFaulted', { decidedMs: 40 * SEC }), P).map((f) => f.seq),
    ).toEqual([1, 2]);
  });
});

describe('StationDiagnosis', () => {
  it('classifies once charger time passes the decision plus the post-decision window, then never again', () => {
    const a = attempt('StationRebooted', { decidedMs: 60 * SEC, evidence: [3] });
    const before = run([fact(started(10 * SEC, 1)), fact(booted(60 * SEC, 'Watchdog')), failed(a)]);
    expect(before.events).toEqual([]);
    expect(before.state.pending).toHaveLength(1);
    const after = run([fact(tick(60 * SEC + P.postDecisionMs))], before.state);
    expect(after.events.map((e) => [e.type, e.seq, e.failure.revision, e.failure.attribution.rule])).toEqual([
      ['FailureClassified', 1, 1, 'charger.restart'],
    ]);
    expect(after.events[0]?.at).toBe(a.decidedAt);
    expect(after.state.pending).toEqual([]);
    expect(run([fact(tick(90 * MIN))], after.state).events).toEqual([]);
  });

  it('a fact counts for a case if it arrived before charger time completed the window, or within the retention', () => {
    const a = attempt('NoTransaction', { decidedMs: 60 * SEC, evidence: [1] });
    const sag = () => fault(30 * SEC, 1, 'UnderVoltage', 'CX006');
    const first = run([fact(status(0, 1, 'Occupied')), failed(a), fact(tick(10 * MIN))]);
    expect(first.events.map((e) => e.failure.attribution.rule)).toEqual(['unknown.no-cause']);
    // Five hours on, inside the retention: the case is held in full, and the late fact reclassifies it.
    const inTime = run([fact(tick(5 * 60 * MIN)), fact(sag())], first.state);
    expect(inTime.events.map((e) => [e.type, e.failure.revision, e.failure.attribution.rule])).toEqual([
      ['FailureReclassified', 2, 'power.fault-code'],
    ]);
    // Seven hours on, past it: the fact counts for nothing, whether the case is held or not yet seen.
    const tooLate = run([fact(tick(7 * 60 * MIN)), fact(sag())], first.state);
    expect(tooLate.events).toEqual([]);
    const attemptLast = run([
      fact(status(0, 1, 'Occupied')),
      fact(tick(7 * 60 * MIN)),
      fact(sag()),
      failed(a, 7 * 60 * MIN),
    ]);
    expect(attemptLast.events.map((e) => e.failure.attribution.rule)).toEqual(['unknown.no-cause']);
  });

  it('a fact too late for a held case whose start is already pruned leaves its answer alone', () => {
    const a = attempt('NoTransaction', { startedMs: 0, decidedMs: 15 * MIN, evidence: [1] });
    const later: DiagnosisInput = { kind: 'Attempt', seq: 99, at: at(6 * 60 * MIN + 10 * MIN), failed: null };
    const held = run([fact(status(0, 1, 'Occupied')), failed(a), fact(tick(6 * 60 * MIN + 10 * MIN)), later]);
    // The prune point has passed the attempt's start, but not its window's end: the case is held.
    expect(held.state.prunedBefore).toBeGreaterThan(a.startedAt);
    expect(held.state.cases).toHaveLength(1);
    const { events } = run([fact(fault(5 * MIN, 1, 'UnderVoltage', 'CX006'))], held.state);
    expect(events).toEqual([]);
  });

  it('a stop reason queued through a long outage still counts: it arrives before the window completes', () => {
    // The charger is silent for ten hours; charging-sessions decides the attempt at the reboot, and
    // the queued stop reason follows the boot notification.
    const tenHours = 10 * 60 * MIN;
    const a = attempt('StationRebooted', { decidedMs: tenHours, evidence: [1] });
    const { events } = run([
      fact(started(10 * SEC, 1, 'tx-1')),
      fact(booted(tenHours, 'PowerUp')),
      fact(ended(20 * SEC, 'tx-1', 'PowerLoss')),
      failed(a, tenHours),
      fact(tick(tenHours + 10 * MIN)),
    ]);
    expect(events.map((e) => e.failure.attribution.rule)).toEqual(['power.stop-reason']);
  });

  it('a flush classifies what is pending with the facts at hand', () => {
    const { state } = run([failed(attempt('NoTransaction'))]);
    const flushed = run([{ kind: 'Flush' }], state);
    expect(flushed.events.map((e) => e.failure.attribution.unknownReason)).toEqual(['NoTransactionNoCause']);
    expect(run([{ kind: 'Flush' }], flushed.state).state).toBe(flushed.state); // nothing left: no change
  });

  it('applies each fact and each attempt event once, and one case per attempt', () => {
    const f = started(10 * SEC, 1);
    const a = attempt('StoppedBeforeThreshold', { evidence: [1] });
    const first = run([fact(f), failed(a)]);
    const replay = run(
      [fact(f), { kind: 'Attempt', seq: attemptSeq, at: a.decidedAt, failed: a }],
      first.state,
    );
    expect(replay.state).toBe(first.state);
    const again = run([failed(a), { kind: 'Flush' }], first.state);
    expect(again.events).toHaveLength(1); // the same attempt under a new seq is still one case
    expect(again.state.cases).toHaveLength(1);
    // Also once it is classified: a repeat under a new seq opens no second case.
    const repeat = run([failed(a), { kind: 'Flush' }], again.state);
    expect(repeat.events).toEqual([]);
    expect(repeat.state.cases).toHaveLength(1);
    expect(repeat.state.pending).toEqual([]);
  });

  it("the evidence bundle holds the attempt's own seqs and the facts the rule used: never empty", () => {
    const facts = [started(10 * SEC, 1, 'tx-1'), ended(60 * SEC, 'tx-1', 'PowerLoss')];
    const { events } = run([
      ...facts.map(fact),
      failed(attempt('StationRebooted', { evidence: [7, 1] })),
      { kind: 'Flush' },
    ]);
    expect(events[0]?.failure.evidence).toEqual([1, 2, 7]);
    expect(events[0]?.failure.policyVersion).toBe('attribution/v1');
  });

  it('a late fact that changes the answer appends a revision; one that changes nothing emits nothing', () => {
    const a = attempt('StoppedBeforeThreshold', { decidedMs: 60 * SEC, evidence: [1] });
    const first = run([
      fact(started(10 * SEC, 1, 'tx-1')),
      fact(ended(60 * SEC, 'tx-1', 'EVDisconnected')),
      failed(a),
      fact(tick(10 * MIN)),
    ]);
    expect(first.events.map((e) => e.failure.attribution.domain)).toEqual(['Unknown']);
    // An offline-queued status arrives late: the car had suspended charging before the unplug.
    const late = run([fact(status(40 * SEC, 1, 'Occupied', { suspension: 'SuspendedEV' }))], first.state);
    expect(late.events.map((e) => [e.type, e.failure.revision, e.failure.attribution.domain])).toEqual([
      ['FailureReclassified', 2, 'Vehicle'],
    ]);
    expect(late.events[0]?.type === 'FailureReclassified' && late.events[0].previous).toEqual({
      domain: 'Unknown',
      rule: 'unknown.no-cause',
      revision: 1,
    });
    expect(late.events[0]?.seq).toBe(2);
    const noop = run([fact(status(45 * SEC, 1, 'Occupied', { suspension: 'SuspendedEV' }))], late.state);
    expect(noop.events).toEqual([]);
  });

  it('keeps evidence behind the slower topic, so a lagging attempts topic still finds it', () => {
    const facts = [started(10 * SEC, 1, 'tx-1'), ended(60 * SEC, 'tx-1', 'StoppedByEV')];
    // Charger events run 10 hours ahead of attempts, well past the 6-hour retention.
    const ahead = run([...facts.map(fact), fact(tick(10 * 60 * MIN))]);
    expect(ahead.state.facts).toHaveLength(2);
    const { events } = run([failed(attempt('StoppedBeforeThreshold'))], ahead.state);
    expect(events.map((e) => e.failure.attribution.domain)).toEqual(['Vehicle']);
    // Once attempts have caught up, the old evidence goes.
    const caughtUp = run(
      [
        { kind: 'Attempt', seq: ++attemptSeq, at: at(10 * 60 * MIN), failed: null },
        fact(tick(10 * 60 * MIN + 10 * MIN)),
      ],
      ahead.state,
    );
    expect(caughtUp.state.facts).toEqual([]);
    expect(caughtUp.state.cases).toEqual([]);
  });

  it('an attempt that started before the prune horizon is expired, even if it was decided after it', () => {
    const ahead = run([fact(tick(P.maxRetentionMs + 10 * MIN))]);
    expect(ahead.state.prunedBefore).toBe(at(10 * MIN));
    const a = attempt('StoppedBeforeThreshold', { startedMs: 5 * MIN, decidedMs: 20 * MIN });
    const { events } = run([failed(a)], ahead.state);
    expect(events.map((e) => e.failure.attribution.unknownReason)).toEqual(['EvidenceExpired']);
  });

  it('past the hard cap, an attempt finds its evidence gone and says so', () => {
    const ahead = run([
      fact(started(10 * SEC, 1, 'tx-1')),
      fact(ended(60 * SEC, 'tx-1', 'StoppedByEV')),
      fact(tick(P.maxRetentionMs + 10 * MIN)),
    ]);
    expect(ahead.state.facts).toEqual([]);
    const { events } = run([failed(attempt('StoppedBeforeThreshold'))], ahead.state);
    expect(events.map((e) => e.failure.attribution.unknownReason)).toEqual(['EvidenceExpired']);
  });
});

describe('StationDiagnosis: properties', () => {
  /** A station's day: attempts one after another on two EVSEs, each with a random kind of evidence. */
  const KINDS = [
    'powerLoss',
    'reboot',
    'lock',
    'sag',
    'evStop',
    'evseHold',
    'unplug',
    'leave',
    'refused',
  ] as const;
  type Kind = (typeof KINDS)[number];
  const day = (kinds: readonly { kind: Kind; evse: number; late: boolean }[], gap = false) => {
    resetSeq();
    const facts: EvidenceFact[] = [];
    const lateFacts: EvidenceFact[] = [];
    const attempts: FailedAttempt[] = [];
    kinds.forEach(({ kind, evse, late }, i) => {
      const t0 = i * 10 * MIN;
      const tx = `tx-${i}`;
      const own: EvidenceFact[] = [status(t0, evse, 'Occupied')];
      let reason = 'StoppedBeforeThreshold';
      let decided = t0 + 60 * SEC;
      const evidence: EvidenceFact[] = [];
      switch (kind) {
        case 'powerLoss':
          own.push(started(t0 + 5 * SEC, evse, tx), booted(t0 + 60 * SEC, 'PowerUp'));
          evidence.push(ended(t0 + 61 * SEC, tx, 'PowerLoss'));
          reason = 'StationRebooted';
          break;
        case 'reboot':
          own.push(started(t0 + 5 * SEC, evse, tx), booted(t0 + 60 * SEC, 'Watchdog'));
          evidence.push(ended(t0 + 61 * SEC, tx, 'Reboot'));
          reason = 'StationRebooted';
          break;
        case 'lock':
          evidence.push(
            status(t0 + 30 * SEC, evse, 'Faulted', {
              errorCode: 'ConnectorLockFailure',
              vendorErrorCode: 'CX001',
            }),
          );
          reason = 'ConnectorFaulted';
          decided = t0 + 30 * SEC;
          break;
        case 'sag':
          own.push(started(t0 + 5 * SEC, evse, tx));
          evidence.push(
            status(t0 + 30 * SEC, evse, 'Faulted', { errorCode: 'UnderVoltage', vendorErrorCode: 'CX006' }),
          );
          own.push(ended(t0 + 30 * SEC, tx, 'Other'));
          reason = 'ConnectorFaulted';
          decided = t0 + 30 * SEC;
          break;
        case 'evStop':
          own.push(started(t0 + 5 * SEC, evse, tx));
          evidence.push(chargingState(t0 + 40 * SEC, tx, 'SuspendedEV'));
          own.push(ended(t0 + 60 * SEC, tx, 'StoppedByEV'));
          break;
        case 'evseHold':
          own.push(started(t0 + 5 * SEC, evse, tx));
          evidence.push(chargingState(t0 + 40 * SEC, tx, 'SuspendedEVSE'));
          own.push(ended(t0 + 60 * SEC, tx, 'Local'));
          reason = 'NoEnergyDelivered';
          break;
        case 'unplug':
          own.push(started(t0 + 5 * SEC, evse, tx), ended(t0 + 60 * SEC, tx, 'EVDisconnected'));
          break;
        case 'leave':
          reason = 'NoTransaction';
          break;
        case 'refused':
          reason = 'AuthorizationRejected';
          decided = t0 + 20 * SEC;
          break;
      }
      own.push(status(t0 + 3 * MIN, evse, 'Available'));
      facts.push(...own);
      // A late fact was queued offline: it reaches the stream after the rest of the day.
      (late ? lateFacts : facts).push(...evidence);
      attempts.push(
        attempt(reason, {
          id: `a${i}`,
          evseId: evse,
          startedMs: t0,
          decidedMs: decided,
          evidence: [own[0]?.seq ?? 1],
        }),
      );
    });
    // With a gap, seven hours pass and another attempt is decided before the late facts arrive: they
    // are past the retention, and whether a case was still held must not change any answer.
    const gapFacts: EvidenceFact[] = [];
    const last = kinds.length * 10 * MIN + (gap ? 7 * 60 * MIN : 0);
    if (gap) {
      gapFacts.push(status(last, 1, 'Occupied'), status(last + 3 * MIN, 1, 'Available'));
      attempts.push(
        attempt('NoTransaction', { id: 'a-gap', evseId: 1, startedMs: last, decidedMs: last + 60 * SEC }),
      );
    }
    // Seqs are arrival order: a late fact gets its seq when it finally arrives.
    const arrival = [...facts.sort((x, y) => x.at - y.at || x.seq - y.seq), ...gapFacts, ...lateFacts].map(
      (f, i) => ({ ...f, seq: i + 1 }),
    );
    const end = tick(last + 30 * MIN);
    return { facts: [...arrival, { ...end, seq: arrival.length + 1 }] as Fact[], attempts };
  };
  const dayArb = fc.array(
    fc.record({ kind: fc.constantFrom(...KINDS), evse: fc.constantFrom(1, 2), late: fc.boolean() }),
    { minLength: 1, maxLength: 12 },
  );
  const attemptInputs = (attempts: readonly FailedAttempt[]) =>
    attempts.map(
      (a, i): DiagnosisInput => ({ kind: 'Attempt', seq: i + 1, at: a.decidedAt as Instant, failed: a }),
    );

  it('the final answers do not depend on how the two topics interleave, late facts included', async () => {
    await fc.assert(
      fc.property(
        dayArb,
        fc.boolean(),
        fc.array(fc.boolean(), { minLength: 80, maxLength: 80 }),
        (kinds, gap, coin) => {
          const { facts, attempts } = day(kinds, gap);
          const f = facts.map((x): DiagnosisInput => ({ kind: 'Fact', fact: x }));
          const a = attemptInputs(attempts);
          const merged: DiagnosisInput[] = [];
          let i = 0;
          let j = 0;
          let k = 0;
          while (i < f.length || j < a.length) {
            const takeFact = j >= a.length || (i < f.length && (coin[k++ % coin.length] ?? true));
            merged.push(takeFact ? (f[i++] as DiagnosisInput) : (a[j++] as DiagnosisInput));
          }
          const flush: DiagnosisInput = { kind: 'Flush' };
          const factsFirst = latest(run([...f, ...a, flush]).events);
          expect(latest(run([...a, ...f, flush]).events)).toEqual(factsFirst);
          expect(latest(run([...merged, flush]).events)).toEqual(factsFirst);
          expect(factsFirst.size).toBe(attempts.length);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('every failed attempt gets exactly one case; revisions count up by one; event seqs have no gaps', async () => {
    await fc.assert(
      fc.property(dayArb, (kinds) => {
        const { facts, attempts } = day(kinds);
        const { events, state } = run([
          ...attemptInputs(attempts),
          ...facts.map((x): DiagnosisInput => ({ kind: 'Fact', fact: x })),
          { kind: 'Flush' },
        ]);
        expect(events.map((e) => e.seq)).toEqual(events.map((_, n) => n + 1));
        const classified = events
          .filter((e) => e.type === 'FailureClassified')
          .map((e) => e.failure.attempt.attemptId);
        expect([...classified].sort()).toEqual(attempts.map((x) => x.attemptId).sort());
        const revisions = new Map<string, number>();
        for (const e of events) {
          const id = e.failure.attempt.attemptId;
          expect(e.failure.revision).toBe((revisions.get(id) ?? 0) + 1);
          revisions.set(id, e.failure.revision);
          expect(e.failure.evidence.length).toBeGreaterThan(0);
          expect(e.failure.attribution.domain === 'Unknown').toBe(
            e.failure.attribution.unknownReason !== null,
          );
        }
        expect(state.pending).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });
});
