import { type ChargerId, ok, type Result } from '@csp/shared-kernel';
import {
  applyPowerObservation,
  emptyStationPower,
  type PowerEvent,
  type PowerObservation,
  type PowerPolicy,
} from '../../domain/station-power.ts';
import type { ConcurrencyConflict } from '../ports/health-store.ts';
import type { PowerUnitOfWork } from '../ports/power-store.ts';

export type ApplyPowerEvents = {
  readonly chargerId: ChargerId;
  readonly observations: readonly PowerObservation[];
};

/**
 * Use case: fold observations into StationPower, then save the aggregate, the outbox and the read
 * model in one transaction. Orchestration only.
 */
export const applyPowerEvents =
  (deps: { readonly uow: PowerUnitOfWork; readonly policy: PowerPolicy }) =>
  async (cmd: ApplyPowerEvents): Promise<Result<{ readonly emitted: number }, ConcurrencyConflict>> =>
    deps.uow.run(async (tx) => {
      const loaded = (await tx.loadPower(cmd.chargerId)) ?? emptyStationPower(cmd.chargerId);
      let state = loaded;
      const events: PowerEvent[] = [];
      for (const o of cmd.observations) {
        const r = applyPowerObservation(state, o, deps.policy);
        state = r.state;
        events.push(...r.events);
      }
      if (state === loaded) return ok({ emitted: 0 }); // every observation was a replay
      const saved = await tx.savePower(state, loaded.version);
      if (!saved.ok) return saved;
      await tx.appendToOutbox(cmd.chargerId, events);
      await tx.project(cmd.chargerId, events);
      return ok({ emitted: events.length });
    });
