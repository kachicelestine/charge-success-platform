import { type ChargerId, ok, type Result } from '@csp/shared-kernel';
import type { AttributionPolicy } from '../../domain/attribution-policy.ts';
import {
  applyInput,
  type DiagnosisInput,
  emptyStationDiagnosis,
  type NumberedEvent,
} from '../../domain/station-diagnosis.ts';
import type { ConcurrencyConflict, DiagnosisUnitOfWork } from '../ports/diagnosis-store.ts';

export type Diagnose = {
  readonly chargerId: ChargerId;
  readonly inputs: readonly DiagnosisInput[];
};

/**
 * Use case: fold one station's inputs (charger facts, failed attempts, a flush) into its
 * StationDiagnosis, then save the aggregate, the outbox and the read model in one transaction.
 * Orchestration only.
 */
export const diagnose =
  (deps: { readonly uow: DiagnosisUnitOfWork; readonly policy: AttributionPolicy }) =>
  async (cmd: Diagnose): Promise<Result<{ readonly emitted: number }, ConcurrencyConflict>> =>
    deps.uow.run(async (tx) => {
      const loaded = (await tx.loadDiagnosis(cmd.chargerId)) ?? emptyStationDiagnosis(cmd.chargerId);
      let state = loaded;
      const events: NumberedEvent[] = [];
      for (const input of cmd.inputs) {
        const r = applyInput(state, input, deps.policy);
        state = r.state;
        events.push(...r.events);
      }
      if (state === loaded) return ok({ emitted: 0 }); // every input was a replay
      const saved = await tx.saveDiagnosis(state, loaded.version);
      if (!saved.ok) return saved;
      await tx.appendToOutbox(cmd.chargerId, events);
      await tx.project(cmd.chargerId, events);
      return ok({ emitted: events.length });
    });

/** Use case: classify everything pending at every station, when the source is finished or idle. */
export const flushAll =
  (deps: { readonly uow: DiagnosisUnitOfWork; readonly policy: AttributionPolicy }) =>
  async (): Promise<Result<{ readonly emitted: number }, ConcurrencyConflict>> => {
    const run = diagnose(deps);
    let emitted = 0;
    for (const chargerId of await deps.uow.stations()) {
      const r = await run({ chargerId, inputs: [{ kind: 'Flush' }] });
      if (!r.ok) return r;
      emitted += r.value.emitted;
    }
    return ok({ emitted });
  };
