import { describe, expect, it } from 'vitest';
import { type Attribution, failedAttempt, sameAnswer } from '../../src/domain/attribution.ts';
import { attempt, SEC } from '../support.ts';

describe('failedAttempt: a failure case can always be proved', () => {
  it('keeps its evidence once each, in order', () => {
    const made = failedAttempt({ ...attempt('NoTransaction'), evidence: [9, 3, 9, 5] });
    expect(made).toMatchObject({ ok: true, value: { evidence: [3, 5, 9] } });
  });

  it('refuses an attempt with no evidence, or one decided before it started', () => {
    expect(failedAttempt({ ...attempt('NoTransaction', { id: 'a-empty' }), evidence: [] })).toEqual({
      ok: false,
      error: { kind: 'InvalidFailedAttempt', attemptId: 'a-empty', problem: 'NoEvidence' },
    });
    expect(
      failedAttempt(attempt('NoTransaction', { id: 'a-back', startedMs: 60 * SEC, decidedMs: 59 * SEC })),
    ).toEqual({
      ok: false,
      error: { kind: 'InvalidFailedAttempt', attemptId: 'a-back', problem: 'DecidedBeforeStart' },
    });
    // Decided the moment it started is a decision, not a clock that stepped back.
    expect(failedAttempt(attempt('NoTransaction', { startedMs: 60 * SEC, decidedMs: 60 * SEC })).ok).toBe(
      true,
    );
  });
});

describe('sameAnswer: what makes a reclassification', () => {
  const base: Attribution = {
    domain: 'Charger',
    unknownReason: null,
    confidence: 'direct',
    mrec: { code: 'CX003', unmappedReason: null },
    rule: 'charger.fault-code',
    nextAction: 'RemoteResetThenTechnician',
    used: [4],
  };

  it('the same answer on other evidence is the same answer', () => {
    expect(sameAnswer(base, { ...base, used: [4, 7, 9] })).toBe(true);
  });

  it.each<[string, Partial<Attribution>]>([
    ['domain', { domain: 'Power' }],
    ['unknown reason', { unknownReason: 'ConflictingEvidence' }],
    ['confidence', { confidence: 'pattern' }],
    ['MREC code', { mrec: { code: 'CX001', unmappedReason: null } }],
    ['rule', { rule: 'charger.restart' }],
    ['next action', { nextAction: 'WatchForRepeats' }],
  ])('a different %s alone is a different answer', (_, change) => {
    expect(sameAnswer(base, { ...base, ...change })).toBe(false);
  });

  it('with no code on either side, a different reason why is a different answer', () => {
    const none: Attribution = { ...base, mrec: { code: null, unmappedReason: 'NoCodeForCause' } };
    expect(sameAnswer(none, { ...none, mrec: { code: null, unmappedReason: 'CodeNotInMrec' } })).toBe(false);
  });
});
