import type { ChargerId, Instant } from '@csp/shared-kernel';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FailedAttempt } from '../../src/domain/attribution.ts';
import {
  ATTRIBUTION_POLICY_V1,
  ATTRIBUTION_POLICY_V2,
  type AttributionPolicy,
} from '../../src/domain/attribution-policy.ts';
import type { EvidenceFact, Fact } from '../../src/domain/fact.ts';
import {
  applyInput,
  type DiagnosisInput,
  emptyStationDiagnosis,
  type NumberedEvent,
  type StationDiagnosis,
  windowOf,
} from '../../src/domain/station-diagnosis.ts';
import type { SessionSupply, SupplyVerdict } from '../../src/domain/supply.ts';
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
  supplyOf,
  T0,
  tick,
} from '../support.ts';

const P = ATTRIBUTION_POLICY_V1;
const CP = 'CP-1' as ChargerId;
beforeEach(() => resetSeq());

const runWith = (
  policy: AttributionPolicy,
  inputs: readonly DiagnosisInput[],
  from: StationDiagnosis = emptyStationDiagnosis(CP),
) => {
  let state = from;
  const events: NumberedEvent[] = [];
  for (const i of inputs) {
    const r = applyInput(state, i, policy);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
};
const run = (inputs: readonly DiagnosisInput[], from?: StationDiagnosis) => runWith(P, inputs, from);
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

  it('an Available at the moment of the decision closes the window', () => {
    const facts = [
      status(0, 1, 'Occupied'),
      status(60 * SEC, 1, 'Available'),
      status(65 * SEC, 1, 'Faulted', { errorCode: 'HighTemperature' }), // the next driver's
    ] as EvidenceFact[];
    expect(windowOf(facts, attempt('NoTransaction', { decidedMs: 60 * SEC }), P).map((f) => f.seq)).toEqual([
      1, 2,
    ]);
  });

  it("only its own EVSE's Available closes the window: not another status, not another EVSE's", () => {
    const facts = [
      status(0, 1, 'Occupied'),
      status(61 * SEC, 1, 'Faulted', { errorCode: 'HighTemperature' }),
      status(62 * SEC, 2, 'Available'), // another EVSE's: not in this window, and it frees nothing here
      booted(70 * SEC, 'Watchdog'),
    ] as EvidenceFact[];
    expect(windowOf(facts, attempt('NoTransaction', { decidedMs: 60 * SEC }), P).map((f) => f.seq)).toEqual([
      1, 2, 4,
    ]);
  });

  it('a station-wide fact reported on EVSE 0 counts for an attempt on any EVSE', () => {
    const facts = [fault(30 * SEC, 0, 'UnderVoltage', 'CX006')] as EvidenceFact[];
    expect(windowOf(facts, attempt('NoTransaction'), P).map((f) => f.seq)).toEqual([1]);
  });

  it('an attempt on EVSE 0 has no EVSE to free and no transaction of its own', () => {
    const facts = [
      started(10 * SEC, 0, 'tx-0'),
      ended(20 * SEC, 'tx-0', 'PowerLoss'),
      status(65 * SEC, 0, 'Available'), // the station's status: it frees no EVSE of this attempt
      booted(70 * SEC, 'Watchdog'),
    ] as EvidenceFact[];
    expect(
      windowOf(facts, attempt('AuthorizationRejected', { evseId: 0, decidedMs: 60 * SEC }), P).map(
        (f) => f.seq,
      ),
    ).toEqual([3, 4]);
  });

  it("a transaction started before the attempt is the last driver's, even when its end names this EVSE", () => {
    const facts = [
      started(-10 * SEC, 1, 'tx-last'),
      status(0, 1, 'Occupied'),
      ended(30 * SEC, 'tx-last', 'PowerLoss', 1),
    ] as EvidenceFact[];
    expect(windowOf(facts, attempt('NoTransaction'), P).map((f) => f.seq)).toEqual([2]);
  });

  it("a transaction started exactly at the attempt's start or decision is its own, to the window's last instant", () => {
    const atStart = [
      started(0, 1, 'tx-a'),
      ended(60 * SEC + P.postDecisionMs, 'tx-a', 'PowerLoss'),
    ] as EvidenceFact[];
    expect(windowOf(atStart, attempt('StoppedBeforeThreshold'), P).map((f) => f.seq)).toEqual([1, 2]);
    const atDecision = [started(60 * SEC, 1, 'tx-b'), ended(90 * SEC, 'tx-b', 'PowerLoss')] as EvidenceFact[];
    expect(windowOf(atDecision, attempt('StoppedBeforeThreshold'), P).map((f) => f.seq)).toEqual([3, 4]);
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
    expect(replay.events).toEqual([]);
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

  it('a fact arriving the instant charger time completes the window is late; one the retention after the start still counts', () => {
    const sag = () => fault(30 * SEC, 1, 'UnderVoltage', 'CX006');
    // Decided ten hours after it started: the retention cannot rescue a fact that missed the window.
    const tenHours = 10 * 60 * MIN;
    const long = attempt('NoTransaction', { decidedMs: tenHours, evidence: [1] });
    const decided = run([
      fact(status(0, 1, 'Occupied')),
      failed(long, tenHours),
      fact(tick(tenHours + P.postDecisionMs)),
    ]);
    expect(decided.events.map((e) => e.failure.attribution.rule)).toEqual(['unknown.no-cause']);
    expect(run([fact(sag())], decided.state).events).toEqual([]);
    // Decided a minute after it started: a fact arriving exactly the retention after the start counts.
    resetSeq();
    const short = attempt('NoTransaction', { decidedMs: 60 * SEC, evidence: [1] });
    const held = run([fact(status(0, 1, 'Occupied')), failed(short), fact(tick(P.retentionMs))]);
    expect(run([fact(sag())], held.state).events.map((e) => [e.type, e.failure.attribution.rule])).toEqual([
      ['FailureReclassified', 'power.fault-code'],
    ]);
  });

  it("a late fact exactly at the attempt's start, or exactly at its window's end, still revisits the case", () => {
    const a = attempt('StoppedBeforeThreshold', { decidedMs: 60 * SEC, evidence: [1] });
    const first = run([fact(started(10 * SEC, 1, 'tx-1')), failed(a), fact(tick(10 * MIN))]);
    expect(first.events.map((e) => e.failure.attribution.rule)).toEqual(['unknown.no-cause']);
    const atEnd = run([fact(ended(60 * SEC + P.postDecisionMs, 'tx-1', 'PowerLoss'))], first.state);
    expect(atEnd.events.map((e) => [e.type, e.failure.attribution.rule])).toEqual([
      ['FailureReclassified', 'power.stop-reason'],
    ]);
    const atStart = run([fact(fault(0, 1, 'UnderVoltage', 'CX006'))], first.state);
    expect(atStart.events.map((e) => [e.type, e.failure.attribution.rule])).toEqual([
      ['FailureReclassified', 'power.fault-code'],
    ]);
  });

  it('a late charger event that is not evidence leaves a classified case alone', () => {
    const first = run([
      fact(status(0, 1, 'Occupied')),
      failed(attempt('NoTransaction')),
      fact(tick(10 * MIN)),
    ]);
    const late = run([fact(tick(30 * SEC))], first.state);
    expect(late.events).toEqual([]);
    expect(late.state.cases).toBe(first.state.cases);
  });

  it('attempts completed by one step are classified in decision order, then by attempt ID, with consecutive seqs', () => {
    const first = run([
      fact(status(0, 1, 'Occupied')),
      failed(attempt('NoTransaction', { id: 'CP-1#first', decidedMs: 10 * SEC })),
      fact(tick(3 * MIN)),
    ]);
    expect(first.events.map((e) => e.seq)).toEqual([1]);
    const tied = (id: string, decidedMs = 5 * MIN) =>
      failed(attempt('NoTransaction', { id, startedMs: 4 * MIN, decidedMs }));
    const batch = run(
      [
        tied('CP-1#c'),
        tied('CP-1#a'),
        tied('CP-1#e', 4 * MIN + 30 * SEC),
        tied('CP-1#d'),
        tied('CP-1#b'),
        fact(tick(5 * MIN + P.postDecisionMs)),
      ],
      first.state,
    );
    expect(batch.events.map((e) => [e.seq, e.failure.attempt.attemptId])).toEqual([
      [2, 'CP-1#e'],
      [3, 'CP-1#a'],
      [4, 'CP-1#b'],
      [5, 'CP-1#c'],
      [6, 'CP-1#d'],
    ]);
  });

  it("nothing is pruned before charger time is known, and the attempts topic's watermark never moves back", () => {
    const decidedMs = 2 * 60 * MIN;
    const ahead = run([failed(attempt('NoTransaction', { startedMs: decidedMs - MIN, decidedMs }))]);
    expect(ahead.state.prunedBefore).toBeNull();
    const behind = run([{ kind: 'Attempt', seq: ++attemptSeq, at: at(60 * MIN), failed: null }], ahead.state);
    expect(behind.state.attemptsWatermark).toBe(at(decidedMs));
  });

  it('a charger whose clock reads 1970 is still on a timeline: instant 0 is a time, not a missing one', () => {
    // Ingestion dates events by the charger's clock, and a charger that lost its clock can report 1970.
    const epoch = -T0; // at(epoch) is instant 0
    const first = run([fact(tick(epoch))]);
    expect(first.state.watermark).toBe(0);
    expect(first.state.prunedBefore).toBe(at(epoch - P.maxRetentionMs));
    const attempts = run([{ kind: 'Attempt', seq: ++attemptSeq, at: at(epoch), failed: null }], first.state);
    expect(attempts.state.attemptsWatermark).toBe(0);
  });

  it('prunes in steps of five minutes of charger time, so a busy station does not rescan on every event', () => {
    const first = run([fact(tick(0))]);
    expect(first.state.prunedBefore).toBe(at(-P.maxRetentionMs));
    const short = run([fact(tick(5 * MIN - 1))], first.state);
    expect(short.state.prunedBefore).toBe(at(-P.maxRetentionMs));
    expect(run([fact(tick(5 * MIN))], short.state).state.prunedBefore).toBe(at(5 * MIN - P.maxRetentionMs));
  });

  it('a prune step drops what is older than its horizon and keeps what sits exactly on it', () => {
    // Both topics six hours and ten minutes on: the horizon is ten minutes after T0.
    const H = 10 * MIN;
    const occupied = status(0, 1, 'Occupied');
    const oldEnd = ended(5 * MIN, 'tx-old', 'Local', 2);
    const edge = status(H, 2, 'Occupied');
    const edgeEnd = ended(H, 'tx-edge', 'Local', 2);
    const old = attempt('NoTransaction', { id: 'CP-1#old', decidedMs: 60 * SEC, evidence: [occupied.seq] });
    const onEdge = attempt('NoTransaction', {
      id: 'CP-1#edge',
      evseId: 2,
      startedMs: 7 * MIN,
      decidedMs: H - P.postDecisionMs, // its window ends exactly on the horizon
      evidence: [edge.seq],
    });
    const supply = (end: EvidenceFact, seq: number): DiagnosisInput => ({
      kind: 'Supply',
      seq,
      supply: supplyOf(end, 'Full'),
    });
    const { state } = run([
      ...[occupied, oldEnd, edge, edgeEnd].map(fact),
      failed(old),
      failed(onEdge),
      supply(oldEnd, 1),
      supply(edgeEnd, 2),
      fact(tick(6 * 60 * MIN + H)),
      { kind: 'Attempt', seq: ++attemptSeq, at: at(6 * 60 * MIN + H), failed: null },
    ]);
    expect(state.prunedBefore).toBe(at(H));
    expect(state.cases.map((c) => c.attempt.attemptId)).toEqual(['CP-1#edge']);
    expect(state.facts.map((f) => f.seq)).toEqual([edge.seq, edgeEnd.seq]);
    expect(state.supplies.map((x) => x.sourceSeq)).toEqual([edgeEnd.seq]);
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
    'quiet',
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
        case 'quiet':
          // Nothing flowed and nothing said who held it back (OCPP 1.6).
          own.push(started(t0 + 5 * SEC, evse, tx), ended(t0 + 60 * SEC, tx, 'Local'));
          reason = 'NoEnergyDelivered';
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

  /** charger-health's verdict on every transaction end, in the order it saw them: by seq. */
  const VERDICTS: readonly SupplyVerdict[] = ['Full', 'Limited', 'Depleting', 'Exhausted', 'Unknown'];
  const supplyInputs = (facts: readonly Fact[], verdicts: readonly SupplyVerdict[]) =>
    facts
      .filter((f): f is EvidenceFact => f.kind === 'TransactionEnded')
      .map(
        (f, n): DiagnosisInput => ({
          kind: 'Supply',
          seq: n + 1,
          supply: supplyOf(f, verdicts[n % verdicts.length] ?? 'Full', [f.seq]),
        }),
      );
  /** Three ordered streams, interleaved by the picks. */
  const merge3 = (streams: readonly (readonly DiagnosisInput[])[], picks: readonly number[]) => {
    const at = streams.map(() => 0);
    const out: DiagnosisInput[] = [];
    let k = 0;
    while (streams.some((x, i) => (at[i] ?? 0) < x.length)) {
      let c = (picks[k++ % picks.length] ?? 0) % streams.length;
      while ((at[c] ?? 0) >= (streams[c]?.length ?? 0)) c = (c + 1) % streams.length;
      out.push(streams[c]?.[at[c] ?? 0] as DiagnosisInput);
      at[c] = (at[c] ?? 0) + 1;
    }
    return out;
  };

  it('under v2 the final answers do not depend on how the three topics interleave, late facts and verdicts included', async () => {
    const P2 = ATTRIBUTION_POLICY_V2;
    await fc.assert(
      fc.property(
        dayArb,
        fc.boolean(),
        fc.array(fc.constantFrom(...VERDICTS), { minLength: 1, maxLength: 12 }),
        fc.array(fc.nat(2), { minLength: 120, maxLength: 120 }),
        (kinds, gap, verdicts, picks) => {
          const { facts, attempts } = day(kinds, gap);
          const f = facts.map((x): DiagnosisInput => ({ kind: 'Fact', fact: x }));
          const a = attemptInputs(attempts);
          const v = supplyInputs(facts, verdicts);
          const flush: DiagnosisInput = { kind: 'Flush' };
          // Verdicts before the attempts: nothing waits. Verdicts last: every wait runs out first.
          const base = latest(runWith(P2, [...f, ...v, ...a, flush]).events);
          expect(latest(runWith(P2, [...a, ...f, ...v, flush]).events)).toEqual(base);
          expect(latest(runWith(P2, [...v, ...a, ...f, flush]).events)).toEqual(base);
          expect(latest(runWith(P2, [...merge3([f, a, v], picks), flush]).events)).toEqual(base);
          expect(base.size).toBe(attempts.length);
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

describe("StationDiagnosis under attribution/v2: the supply verdict of the attempt's own transaction", () => {
  const P2 = ATTRIBUTION_POLICY_V2;
  const WAIT = P2.supplyWaitMs ?? 0;
  let supplySeq = 0;
  beforeEach(() => {
    supplySeq = 0;
  });
  const verdict = (x: SessionSupply, seq = ++supplySeq): DiagnosisInput => ({
    kind: 'Supply',
    seq,
    supply: x,
  });
  /** A 2.0.1 driver turned away by a drained site: the charger held energy back and nothing flowed. */
  const drained = (t0 = 0, id = 'a-d', evseId = 1) => {
    const occupied = status(t0, evseId, 'Occupied');
    const facts = [
      occupied,
      started(t0 + 5 * SEC, evseId, `tx-${id}`),
      chargingState(t0 + 20 * SEC, `tx-${id}`, 'SuspendedEVSE'),
      ended(t0 + 60 * SEC, `tx-${id}`, 'Local'),
      status(t0 + 90 * SEC, evseId, 'Available'),
    ];
    const end = facts[3] as EvidenceFact;
    const a = attempt('NoEnergyDelivered', {
      id,
      evseId,
      startedMs: t0,
      decidedMs: t0 + 60 * SEC,
      evidence: [occupied.seq],
    });
    return { facts: facts.map(fact), end, a, windowEndMs: t0 + 60 * SEC + 2 * MIN };
  };
  const classified = (events: readonly NumberedEvent[]) =>
    events.map((e) => [e.type, e.failure.attribution.rule, e.failure.revision]);

  it('waits for the verdict once its window is complete, then answers by it', () => {
    const d = drained();
    const waiting = runWith(P2, [...d.facts, failed(d.a), fact(tick(d.windowEndMs + MIN))]);
    expect(waiting.events).toEqual([]);
    expect(waiting.state.pending).toHaveLength(1);
    const exhausted = supplyOf(d.end, 'Exhausted', [3, 7, d.end.seq]);
    const { events, state } = runWith(P2, [verdict(exhausted)], waiting.state);
    expect(classified(events)).toEqual([['FailureClassified', 'power.supply-exhausted', 1]]);
    expect(events[0]?.failure).toMatchObject({ awaitingSupply: [], policyVersion: 'attribution/v2' });
    expect(events[0]?.failure.attribution.confidence).toBe('pattern');
    // The verdict's chain is in the evidence bundle, next to the attempt's own seq.
    expect(events[0]?.failure.evidence).toEqual([1, 3, 7, d.end.seq].sort((x, y) => x - y));
    expect(state.pending).toEqual([]);
  });

  it('decides with what is at hand once the wait runs out; the late verdict appends a revision', () => {
    const d = drained();
    const before = runWith(P2, [...d.facts, failed(d.a), fact(tick(d.windowEndMs + WAIT - 1))]);
    expect(before.events).toEqual([]);
    const decided = runWith(P2, [fact(tick(d.windowEndMs + WAIT))], before.state);
    expect(classified(decided.events)).toEqual([['FailureClassified', 'charger.suspended-evse', 1]]);
    expect(decided.events[0]?.failure.awaitingSupply).toEqual([d.end.seq]);
    const late = runWith(P2, [verdict(supplyOf(d.end, 'Exhausted'))], decided.state);
    expect(classified(late.events)).toEqual([['FailureReclassified', 'power.supply-exhausted', 2]]);
    expect(late.events[0]).toMatchObject({
      at: d.end.at,
      previous: { domain: 'Charger', rule: 'charger.suspended-evse', revision: 1 },
    });
    expect(late.state.cases[0]?.awaitingSupply).toEqual([]);
  });

  it('a late verdict that changes nothing emits nothing, and the case stops waiting', () => {
    const d = drained();
    const decided = runWith(P2, [...d.facts, failed(d.a), fact(tick(d.windowEndMs + WAIT))]);
    const late = runWith(P2, [verdict(supplyOf(d.end, 'Full'))], decided.state);
    expect(late.events).toEqual([]);
    expect(late.state.cases[0]).toMatchObject({ revision: 1, awaitingSupply: [] });
    expect(late.state.cases[0]?.evidence).toEqual(decided.state.cases[0]?.evidence);
  });

  it('an attempt with no transaction never waits; neither does any attempt under v1', () => {
    const occupied = status(0, 1, 'Occupied');
    const leave = attempt('NoTransaction', { startedMs: 0, decidedMs: 60 * SEC, evidence: [occupied.seq] });
    const noTx = runWith(P2, [fact(occupied), failed(leave), fact(tick(3 * MIN))]);
    expect(classified(noTx.events)).toEqual([['FailureClassified', 'unknown.no-cause', 1]]);
    resetSeq();
    const d = drained();
    const v1 = runWith(P, [...d.facts, failed(d.a), fact(tick(d.windowEndMs))]);
    expect(classified(v1.events)).toEqual([['FailureClassified', 'charger.suspended-evse', 1]]);
    expect(v1.state.cases[0]?.awaitingSupply).toEqual([]);
  });

  it('a verdict may arrive before its transaction end and before the attempt; each signal is applied once', () => {
    const d = drained();
    const x = supplyOf(d.end, 'Exhausted');
    const first = runWith(P2, [verdict(x, 1), ...d.facts, failed(d.a), fact(tick(d.windowEndMs))]);
    expect(classified(first.events)).toEqual([['FailureClassified', 'power.supply-exhausted', 1]]);
    // A redelivered signal, and a second verdict on the same transaction end, change nothing.
    const again = runWith(P2, [verdict(x, 1), verdict({ ...x, verdict: 'Full' }, 2)], first.state);
    expect(again.events).toEqual([]);
    expect(again.state.supplies).toEqual([x]);
    expect(again.state.lastSupplySeq).toBe(2);
    // The seq high-water mark never moves back, and a seq already applied is not applied again.
    expect(runWith(P2, [verdict(x, 1)], again.state).state).toBe(again.state);
    expect(runWith(P2, [verdict({ ...x, verdict: 'Full' }, 2)], again.state).state).toBe(again.state);
    // A signal of a kind diagnostics doesn't read still moves the high-water mark.
    expect(runWith(P2, [{ kind: 'Supply', seq: 3, supply: null }], again.state).state.lastSupplySeq).toBe(3);
  });

  it('a case waiting for its verdict keeps its window past the retention, so the verdict still counts', () => {
    const d = drained();
    const decided = runWith(P2, [...d.facts, failed(d.a), fact(tick(d.windowEndMs + WAIT))]);
    // Seven hours on both topics: without the hold, the case and its facts would be pruned by now.
    const later = runWith(
      P2,
      [fact(tick(7 * 60 * MIN)), { kind: 'Attempt', seq: 99, at: at(7 * 60 * MIN), failed: null }],
      decided.state,
    );
    expect(later.state.cases.map((c) => c.attempt.attemptId)).toEqual([d.a.attemptId]);
    expect(later.state.prunedBefore).toBe(d.a.startedAt);
    // A verdict on any transaction end exactly at the prune point is still kept.
    const onPrunePoint = supplyOf(ended(0, 'tx-other', 'Local', 2), 'Full');
    expect(runWith(P2, [verdict(onPrunePoint)], later.state).state.supplies).toEqual([onPrunePoint]);
    const late = runWith(P2, [verdict(supplyOf(d.end, 'Exhausted'))], later.state);
    expect(classified(late.events)).toEqual([['FailureReclassified', 'power.supply-exhausted', 2]]);
    // Once it has its verdict, the hold lifts at the next prune step.
    const pruned = runWith(P2, [fact(tick(7 * 60 * MIN + 10 * MIN))], late.state);
    expect(pruned.state.cases).toEqual([]);
    expect(pruned.state.supplies).toEqual([]);
  });

  it('past the hard cap a case stops waiting, and a verdict that comes later counts for nothing', () => {
    const d = drained();
    const decided = runWith(P2, [...d.facts, failed(d.a), fact(tick(d.windowEndMs + WAIT))]);
    const capped = runWith(
      P2,
      [fact(tick(d.a.startedAt - at(0) + P2.maxRetentionMs + 10 * MIN))],
      decided.state,
    );
    expect(capped.state.cases).toEqual([]);
    const late = runWith(P2, [verdict(supplyOf(d.end, 'Exhausted'))], capped.state);
    expect(late.events).toEqual([]);
    expect(late.state.supplies).toEqual([]);
  });

  it('a case stops waiting the moment the hard cap passes its start, not at the next prune step', () => {
    // Two drained drivers, two minutes apart. The later one, still inside the cap, holds the
    // horizon close enough that no prune step runs when the cap passes the first one's start.
    const first = drained(0, 'a-1');
    const second = drained(2 * MIN, 'a-2');
    const decided = runWith(P2, [
      ...first.facts,
      ...second.facts,
      failed(first.a),
      failed(second.a),
      fact(tick(second.windowEndMs + WAIT)),
    ]);
    expect(decided.state.cases.map((c) => c.awaitingSupply)).toEqual([[first.end.seq], [second.end.seq]]);
    const held = runWith(
      P2,
      [fact(tick(7 * 60 * MIN)), { kind: 'Attempt', seq: 99, at: at(7 * 60 * MIN), failed: null }],
      decided.state,
    );
    expect(held.state.prunedBefore).toBe(first.a.startedAt);
    // At the cap's own instant the first case still waits: its verdict still counts.
    const atCap = runWith(P2, [fact(tick(P2.maxRetentionMs))], held.state);
    expect(
      runWith(P2, [verdict(supplyOf(first.end, 'Exhausted'))], atCap.state).events.map((e) => [
        e.failure.attempt.attemptId,
        e.failure.revision,
      ]),
    ).toEqual([['a-1', 2]]);
    const capped = runWith(P2, [fact(tick(P2.maxRetentionMs + 1))], held.state);
    expect(capped.state.prunedBefore).toBe(first.a.startedAt);
    // The first case is past the cap: its verdict counts for nothing. The second still waits.
    const late = runWith(
      P2,
      [verdict(supplyOf(first.end, 'Exhausted')), verdict(supplyOf(second.end, 'Exhausted'))],
      capped.state,
    );
    expect(late.events.map((e) => [e.failure.attempt.attemptId, e.failure.revision])).toEqual([['a-2', 2]]);
  });

  it('a case whose window straddles the hard cap stops waiting: its verdict never re-runs a cut window', () => {
    // Decided three hours after it started: the cap can pass its start while its window is still held.
    const occupied = status(0, 1, 'Occupied');
    const facts = [
      occupied,
      started(5 * SEC, 1, 'tx-long'),
      chargingState(20 * SEC, 'tx-long', 'SuspendedEVSE'),
      ended(3 * 60 * MIN, 'tx-long', 'Local'),
    ];
    const end = facts[3] as EvidenceFact;
    const a = attempt('NoEnergyDelivered', {
      id: 'a-long',
      decidedMs: 3 * 60 * MIN,
      evidence: [occupied.seq],
    });
    const windowEndMs = 3 * 60 * MIN + 2 * MIN;
    const decided = runWith(P2, [...facts.map(fact), failed(a), fact(tick(windowEndMs + WAIT))]);
    expect(decided.state.cases[0]?.awaitingSupply).toEqual([end.seq]);
    const capped = runWith(P2, [fact(tick(P2.maxRetentionMs + 60 * MIN))], decided.state);
    expect(capped.state.prunedBefore).toBe(at(60 * MIN));
    expect(capped.state.cases[0]).toMatchObject({ revision: 1, awaitingSupply: [] });
    expect(runWith(P2, [verdict(supplyOf(end, 'Exhausted'))], capped.state).events).toEqual([]);
  });

  it('a flush decides an attempt still waiting; its verdict can still reclassify it', () => {
    const d = drained();
    const flushed = runWith(P2, [...d.facts, failed(d.a), { kind: 'Flush' }]);
    expect(classified(flushed.events)).toEqual([['FailureClassified', 'charger.suspended-evse', 1]]);
    const late = runWith(P2, [verdict(supplyOf(d.end, 'Exhausted'))], flushed.state);
    expect(classified(late.events)).toEqual([['FailureReclassified', 'power.supply-exhausted', 2]]);
  });

  it("a late transaction end that counts makes its case wait for that end's verdict", () => {
    const d = drained();
    const [occupied, start, hold, , free] = d.facts;
    // The end was queued offline: the case is decided without it. It reaches the stream later, with
    // the next seq, and its verdict follows it.
    const decided = runWith(P2, [
      occupied as DiagnosisInput,
      start as DiagnosisInput,
      hold as DiagnosisInput,
      free as DiagnosisInput,
      failed(d.a),
      fact(tick(d.windowEndMs + WAIT)),
    ]);
    expect(decided.state.cases[0]?.awaitingSupply).toEqual([]);
    const end = ended(60 * SEC, 'tx-a-d', 'Local');
    const withEnd = runWith(P2, [fact(end)], decided.state);
    expect(withEnd.events).toEqual([]);
    expect(withEnd.state.cases[0]?.awaitingSupply).toEqual([end.seq]);
    const late = runWith(P2, [verdict(supplyOf(end, 'Exhausted'))], withEnd.state);
    expect(classified(late.events)).toEqual([['FailureReclassified', 'power.supply-exhausted', 2]]);
  });

  it('an attempt with two transactions waits for both verdicts, and answers by them together', () => {
    const occupied = status(0, 1, 'Occupied');
    const facts = [
      occupied,
      started(5 * SEC, 1, 'tx-1'),
      ended(20 * SEC, 'tx-1', 'Local'),
      started(25 * SEC, 1, 'tx-2'),
      chargingState(30 * SEC, 'tx-2', 'SuspendedEVSE'),
      ended(60 * SEC, 'tx-2', 'Local'),
    ];
    const [first, second] = [facts[2], facts[5]] as EvidenceFact[];
    const a = attempt('NoEnergyDelivered', { id: 'a-two', evidence: [occupied.seq] });
    const decided = runWith(P2, [...facts.map(fact), failed(a), fact(tick(60 * SEC + 2 * MIN + WAIT))]);
    expect(decided.state.cases[0]?.awaitingSupply).toEqual([first?.seq, second?.seq]);
    // The first verdict changes nothing; the case still waits for the second, which decides it.
    const one = runWith(P2, [verdict(supplyOf(first as EvidenceFact, 'Full'))], decided.state);
    expect(one.events).toEqual([]);
    expect(one.state.cases[0]?.awaitingSupply).toEqual([second?.seq]);
    const both = runWith(P2, [verdict(supplyOf(second as EvidenceFact, 'Exhausted'))], one.state);
    expect(classified(both.events)).toEqual([['FailureReclassified', 'power.supply-exhausted', 2]]);
    expect(both.state.cases[0]?.awaitingSupply).toEqual([]);
  });

  it('at one prune step, a case past the hard cap stops waiting while one inside it keeps waiting', () => {
    // The first driver's attempt runs three hours, so its window outlives the cap passing its start.
    const occupied = status(0, 1, 'Occupied');
    const longFacts = [
      occupied,
      started(5 * SEC, 1, 'tx-long'),
      chargingState(20 * SEC, 'tx-long', 'SuspendedEVSE'),
      ended(3 * 60 * MIN, 'tx-long', 'Local'),
    ];
    const longEnd = longFacts[3] as EvidenceFact;
    const long = attempt('NoEnergyDelivered', {
      id: 'a-long',
      decidedMs: 3 * 60 * MIN,
      evidence: [occupied.seq],
    });
    const other = drained(30 * MIN, 'a-other', 2);
    const decided = runWith(P2, [
      ...longFacts.map(fact),
      ...other.facts,
      failed(long),
      failed(other.a),
      fact(tick(3 * 60 * MIN + 2 * MIN + WAIT)),
    ]);
    const waits = (st: StationDiagnosis) => st.cases.map((c) => [c.attempt.attemptId, c.awaitingSupply]);
    expect(waits(decided.state)).toEqual([
      ['a-other', [other.end.seq]],
      ['a-long', [longEnd.seq]],
    ]);
    // The cap passes the long attempt's start, not the other's: one step clears one wait only.
    const capped = runWith(P2, [fact(tick(P2.maxRetentionMs + 20 * MIN))], decided.state);
    expect(capped.state.prunedBefore).toBe(at(20 * MIN));
    expect(waits(capped.state)).toEqual([
      ['a-other', [other.end.seq]],
      ['a-long', []],
    ]);
    const late = runWith(
      P2,
      [verdict(supplyOf(longEnd, 'Exhausted')), verdict(supplyOf(other.end, 'Exhausted'))],
      capped.state,
    );
    expect(late.events.map((e) => [e.failure.attempt.attemptId, e.failure.revision])).toEqual([
      ['a-other', 2],
    ]);
  });
});
