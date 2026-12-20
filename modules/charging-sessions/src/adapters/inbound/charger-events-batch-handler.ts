import type { ContractValidator } from '@csp/event-contracts';
import { ChargerId } from '@csp/shared-kernel';
import type { ApplyChargerEvents } from '../../application/commands/apply-charger-events.ts';
import type { ConcurrencyConflict } from '../../application/ports/charging-store.ts';
import type { Observation } from '../../domain/observation.ts';
import { toObservation } from './observation-mapper.ts';

type UseCase = (
  cmd: ApplyChargerEvents,
) => Promise<{ ok: true; value: { emitted: number } } | { ok: false; error: ConcurrencyConflict }>;

export type InboundMessage = { readonly key: string | null; readonly value: string };

/** Inbound adapter for `charger-events.v1`: validate, group by charger in order, apply. */
export const createChargerEventsBatchHandler = (deps: {
  readonly apply: UseCase;
  readonly contracts: ContractValidator;
  readonly onInvalid?: (reason: string, message: InboundMessage) => void;
}) => {
  return async (messages: readonly InboundMessage[]) => {
    const byCharger = new Map<string, Observation[]>();
    let invalid = 0;
    for (const m of messages) {
      let json: unknown;
      try {
        json = JSON.parse(m.value);
      } catch {
        invalid++;
        deps.onInvalid?.('NotJson', m);
        continue;
      }
      const checked = deps.contracts.check('charger-events.v1', json);
      if (!checked.ok) {
        invalid++;
        deps.onInvalid?.(checked.error.errors.join('; '), m);
        continue;
      }
      const obs = toObservation(checked.value);
      if (!obs) {
        invalid++;
        continue;
      }
      const list = byCharger.get(checked.value.chargerId) ?? [];
      list.push(obs);
      byCharger.set(checked.value.chargerId, list);
    }
    let emitted = 0;
    for (const [raw, observations] of byCharger) {
      const id = ChargerId(raw);
      if (!id.ok) continue;
      const r = await deps.apply({ chargerId: id.value, observations });
      if (!r.ok) throw new Error(`StationActivity ${raw} was saved by another writer`);
      emitted += r.value.emitted;
    }
    return { emitted, invalid, chargers: byCharger.size };
  };
};
