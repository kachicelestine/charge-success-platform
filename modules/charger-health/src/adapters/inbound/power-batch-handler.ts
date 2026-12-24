import type { ContractValidator } from '@csp/event-contracts';
import { ChargerId } from '@csp/shared-kernel';
import type { ApplyPowerEvents } from '../../application/commands/apply-power-events.ts';
import type { ConcurrencyConflict } from '../../application/ports/health-store.ts';
import type { PowerObservation } from '../../domain/station-power.ts';
import { toPowerObservation } from './power-observation-mapper.ts';

type UseCase = (
  cmd: ApplyPowerEvents,
) => Promise<{ ok: true; value: { emitted: number } } | { ok: false; error: ConcurrencyConflict }>;

export type PowerInboundMessage = { readonly key: string | null; readonly value: string };

/** Inbound adapter for `charger-events.v1` → StationPower: validate, map, group by station, apply. */
export const createPowerBatchHandler = (deps: {
  readonly apply: UseCase;
  readonly contracts: ContractValidator;
  readonly onInvalid?: (reason: string, message: PowerInboundMessage) => void;
}) => {
  return async (messages: readonly PowerInboundMessage[]) => {
    const byCharger = new Map<string, PowerObservation[]>();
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
      const obs = toPowerObservation(checked.value);
      if (!obs) {
        invalid++;
        deps.onInvalid?.('UnparseableTime', m);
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
      if (!r.ok) throw new Error(`StationPower ${raw} was saved by another writer`);
      emitted += r.value.emitted;
    }
    return { emitted, invalid, chargers: byCharger.size };
  };
};
