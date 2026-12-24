import { type ChargerId, ok, type Result } from '@csp/shared-kernel';
import type { HealthObservation } from '../../domain/observation.ts';
import {
  type Accrual,
  applyHealthObservation,
  emptyStationHealth,
  type HealthEvent,
} from '../../domain/station-health.ts';
import type { ConcurrencyConflict, HealthUnitOfWork } from '../ports/health-store.ts';

export type ApplyHealthEvents = {
  readonly chargerId: ChargerId;
  readonly observations: readonly HealthObservation[];
};

/** Use case: fold observations into StationHealth; save the aggregate and the projection atomically. */
export const applyHealthEvents =
  (deps: { readonly uow: HealthUnitOfWork }) =>
  async (cmd: ApplyHealthEvents): Promise<Result<{ readonly changes: number }, ConcurrencyConflict>> =>
    deps.uow.run(async (tx) => {
      const loaded = (await tx.loadHealth(cmd.chargerId)) ?? emptyStationHealth(cmd.chargerId);
      let state = loaded;
      const accruals: Accrual[] = [];
      const events: HealthEvent[] = [];
      for (const o of cmd.observations) {
        const r = applyHealthObservation(state, o);
        state = r.state;
        accruals.push(...r.accruals);
        events.push(...r.events);
      }
      if (state === loaded) return ok({ changes: 0 });
      const saved = await tx.saveHealth(state, loaded.version);
      if (!saved.ok) return saved;
      await tx.project(cmd.chargerId, accruals, events, state, loaded.lastSeq);
      return ok({ changes: events.length });
    });
