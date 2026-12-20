import type { ContractValidator } from '@csp/event-contracts';
import { ChargerId } from '@csp/shared-kernel';
import type { ApplyHealthEvents } from '../../application/commands/apply-health-events.ts';
import type { ConcurrencyConflict } from '../../application/ports/health-store.ts';
import type { HealthObservation } from '../../domain/observation.ts';
import { toHealthObservation } from './observation-mapper.ts';

type UseCase = (
  cmd: ApplyHealthEvents,
) => Promise<{ ok: true; value: { changes: number } } | { ok: false; error: ConcurrencyConflict }>;

export const createHealthBatchHandler = (deps: {
  readonly apply: UseCase;
  readonly contracts: ContractValidator;
}) => {
  return async (messages: readonly { readonly key: string | null; readonly value: string }[]) => {
    const byCharger = new Map<string, HealthObservation[]>();
    let invalid = 0;
    for (const m of messages) {
      let json: unknown;
      try {
        json = JSON.parse(m.value);
      } catch {
        invalid++;
        continue;
      }
      const checked = deps.contracts.check('charger-events.v1', json);
      const obs = checked.ok ? toHealthObservation(checked.value) : null;
      if (!checked.ok || !obs) {
        invalid++;
        continue;
      }
      const list = byCharger.get(checked.value.chargerId) ?? [];
      list.push(obs);
      byCharger.set(checked.value.chargerId, list);
    }
    for (const [raw, observations] of byCharger) {
      const id = ChargerId(raw);
      if (!id.ok) continue;
      const r = await deps.apply({ chargerId: id.value, observations });
      if (!r.ok) throw new Error(`StationHealth ${raw} was saved by another writer`);
    }
    return { invalid, chargers: byCharger.size };
  };
};
