import { type ChargerId, ok, type Result } from '@csp/shared-kernel';
import type { Observation } from '../../domain/observation.ts';
import type { ChargingPolicies } from '../../domain/policies.ts';
import { applyObservation, emptyStationActivity, type NumberedEvent } from '../../domain/station-activity.ts';
import type { ChargingUnitOfWork, ConcurrencyConflict } from '../ports/charging-store.ts';

export type ApplyChargerEvents = {
  readonly chargerId: ChargerId;
  readonly observations: readonly Observation[];
};

/**
 * Use case: fold one charger's observations into its StationActivity, then save the aggregate,
 * the outbox and the read model in one transaction. Orchestration only.
 */
export const applyChargerEvents =
  (deps: { readonly uow: ChargingUnitOfWork; readonly policies: ChargingPolicies }) =>
  async (cmd: ApplyChargerEvents): Promise<Result<{ readonly emitted: number }, ConcurrencyConflict>> =>
    deps.uow.run(async (tx) => {
      const loaded = (await tx.loadActivity(cmd.chargerId)) ?? emptyStationActivity(cmd.chargerId);
      let state = loaded;
      const events: NumberedEvent[] = [];
      for (const o of cmd.observations) {
        const r = applyObservation(state, o, deps.policies);
        state = r.state;
        events.push(...r.events);
      }
      if (state === loaded) return ok({ emitted: 0 }); // every observation was a replay
      const saved = await tx.saveActivity(state, loaded.version);
      if (!saved.ok) return saved;
      await tx.appendToOutbox(cmd.chargerId, events);
      await tx.project(cmd.chargerId, events);
      return ok({ emitted: events.length });
    });
