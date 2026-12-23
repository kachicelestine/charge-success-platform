import { createContractValidator } from '@csp/event-contracts';
import { type ChargerId, ok } from '@csp/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryDiagnosisStore } from '../../src/adapters/outbound/in-memory-diagnosis-store.ts';
import { diagnose, flushAll } from '../../src/application/commands/diagnose.ts';
import { diagnosisQueries } from '../../src/application/queries/attribution-summary.ts';
import { ATTRIBUTION_POLICY_V1 } from '../../src/domain/attribution-policy.ts';
import {
  applyInput,
  type DiagnosisInput,
  emptyStationDiagnosis,
} from '../../src/domain/station-diagnosis.ts';
import { attempt, ended, MIN, resetSeq, SEC, started, status, T0, tick } from '../support.ts';

const CP = 'CP-1' as ChargerId;
const contracts = createContractValidator();
beforeEach(() => resetSeq());

const setup = () => {
  const uow = new InMemoryDiagnosisStore();
  const deps = { uow, policy: ATTRIBUTION_POLICY_V1 };
  return { uow, run: diagnose(deps), flush: flushAll(deps), queries: diagnosisQueries(uow) };
};
const range = { from: new Date(T0).toISOString(), to: new Date(T0 + 86_400_000).toISOString() };

describe('diagnose: the use case', () => {
  it('saves the aggregate, publishes failures.v1 that meets the contract, and projects the latest answer', async () => {
    const { uow, run, queries } = setup();
    const a = attempt('StoppedBeforeThreshold', { evidence: [1] });
    const inputs: DiagnosisInput[] = [
      { kind: 'Fact', fact: started(10 * SEC, 1, 'tx-1') },
      { kind: 'Fact', fact: ended(60 * SEC, 'tx-1', 'EVDisconnected') },
      { kind: 'Attempt', seq: 4, at: a.decidedAt, failed: a },
      { kind: 'Fact', fact: tick(10 * MIN) },
    ];
    expect(await run({ chargerId: CP, inputs })).toEqual(ok({ emitted: 1 }));
    // An offline status arrives late and changes the answer: a second, appended event.
    const late: DiagnosisInput = {
      kind: 'Fact',
      fact: status(40 * SEC, 1, 'Occupied', { suspension: 'SuspendedEV' }),
    };
    expect(await run({ chargerId: CP, inputs: [late] })).toEqual(ok({ emitted: 1 }));

    expect(uow.outbox.map((m) => [m.topic, m.key, m.value.id, m.value.type, m.value.failure.domain])).toEqual(
      [
        ['failures.v1', 'CP-1', 'CP-1:f:1', 'FailureClassified', 'Unknown'],
        ['failures.v1', 'CP-1', 'CP-1:f:2', 'FailureReclassified', 'Vehicle'],
      ],
    );
    for (const m of uow.outbox)
      expect(contracts.check('failures.v1', JSON.parse(JSON.stringify(m.value)))).toMatchObject({ ok: true });
    const [view] = await queries.failures({ ...range, limit: 10 });
    expect(view).toMatchObject({
      attemptId: 'CP-1#a1',
      domain: 'Vehicle',
      revision: 2,
      rule: 'vehicle.suspended-ev',
    });
    expect(await queries.summary(range)).toMatchObject({
      failures: 1,
      byDomain: { Vehicle: 1, Unknown: 0 },
      unknownShare: 0,
      byRule: [{ rule: 'vehicle.suspended-ev', count: 1 }],
    });
    expect(uow.diagnoses.get(CP)?.version).toBe(2);
  });

  it('a replay changes nothing and saves nothing', async () => {
    const { uow, run } = setup();
    const inputs: DiagnosisInput[] = [{ kind: 'Fact', fact: started(10 * SEC, 1) }];
    await run({ chargerId: CP, inputs });
    expect(await run({ chargerId: CP, inputs })).toEqual(ok({ emitted: 0 }));
    expect(uow.diagnoses.get(CP)?.version).toBe(1);
  });

  it('flushAll classifies what every station still has pending', async () => {
    const { uow, run, flush } = setup();
    const a = attempt('NoTransaction');
    await run({ chargerId: CP, inputs: [{ kind: 'Attempt', seq: 1, at: a.decidedAt, failed: a }] });
    await run({ chargerId: 'CP-2' as ChargerId, inputs: [{ kind: 'Fact', fact: tick(0) }] });
    expect(await flush()).toEqual(ok({ emitted: 1 }));
    expect(uow.outbox.map((m) => m.value.failure.unknownReason)).toEqual(['NoTransactionNoCause']);
  });

  it('of two overlapping saves at the same version, exactly one wins and only its outbox is published', async () => {
    const { uow, run } = setup();
    await run({ chargerId: CP, inputs: [{ kind: 'Fact', fact: tick(0) }] });
    const save = (note: number) =>
      uow.run(async (tx) => {
        const s = await tx.loadDiagnosis(CP);
        if (!s) throw new Error('missing');
        await tx.appendToOutbox(CP, []);
        const saved = await tx.saveDiagnosis({ ...s, eventCount: note }, 1);
        await new Promise((resolve) => setTimeout(resolve, 5)); // commit later, while the other one runs
        return saved;
      });
    const results = await Promise.all([save(10), save(20)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toMatchObject([{ error: { kind: 'ConcurrencyConflict' } }]);
    expect(uow.diagnoses.get(CP)?.version).toBe(2);
  });

  it('a save against a stale version is a conflict: nothing staged is published, projected or saved', async () => {
    const { uow, run, queries } = setup();
    await run({ chargerId: CP, inputs: [{ kind: 'Fact', fact: tick(0) }] });
    const before = uow.diagnoses.get(CP);
    // A real failure event to stage, so a store that committed after a conflict would show it.
    const a = attempt('NoTransaction');
    const staged = applyInput(
      applyInput(
        emptyStationDiagnosis(CP),
        { kind: 'Attempt', seq: 1, at: a.decidedAt, failed: a },
        ATTRIBUTION_POLICY_V1,
      ).state,
      { kind: 'Flush' },
      ATTRIBUTION_POLICY_V1,
    ).events;
    expect(staged).toHaveLength(1);
    const r = await uow.run(async (tx) => {
      const s = await tx.loadDiagnosis(CP);
      if (!s) throw new Error('missing');
      await tx.appendToOutbox(CP, staged);
      await tx.project(CP, staged);
      return tx.saveDiagnosis({ ...s, eventCount: 99 }, 0);
    });
    expect(r).toMatchObject({ ok: false, error: { kind: 'ConcurrencyConflict' } });
    expect(uow.outbox).toEqual([]);
    expect(await queries.failures({ ...range, limit: 10 })).toEqual([]);
    expect(uow.diagnoses.get(CP)).toEqual(before);
  });
});
