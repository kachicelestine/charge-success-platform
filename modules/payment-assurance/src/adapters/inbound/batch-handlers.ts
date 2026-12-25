import type { ContractValidator, Topic } from '@csp/event-contracts';
import { ChargerId } from '@csp/shared-kernel';
import type { Assured, AssurePayments } from '../../application/commands/assure-payments.ts';
import type { ConcurrencyConflict } from '../../application/ports/payments-store.ts';
import type { PaymentInput } from '../../domain/station-payments.ts';
import { type Mapped, toAttemptInput, toPaymentInput, toSessionInput } from './mappers.ts';

type UseCase = (
  cmd: AssurePayments,
) => Promise<{ ok: true; value: Assured } | { ok: false; error: ConcurrencyConflict }>;

export type InboundMessage = { readonly key: string | null; readonly value: string };
type Deps = {
  readonly apply: UseCase;
  readonly contracts: ContractValidator;
  readonly onInvalid?: (reason: string, message: InboundMessage) => void;
};

/**
 * Validate against the contract, map, group by station in order, apply once per station. Every
 * topic is read tolerantly: a value an extensible enum doesn't list yet (a new payment source, a new
 * attempt trigger) is let through, and closed fields are still checked. A message that breaks the
 * contract, the money rules or the charger ID rules is counted invalid and reported, never dropped.
 */
const handler =
  <T extends Topic>(topic: T, map: (value: never) => Mapped) =>
  (deps: Deps) =>
  async (messages: readonly InboundMessage[]) => {
    const byCharger = new Map<ChargerId, PaymentInput[]>();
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
      const checked = deps.contracts.read(topic, json);
      if (!checked.ok) {
        invalid++;
        deps.onInvalid?.(checked.error.errors.join('; '), m);
        continue;
      }
      const value = checked.value as { readonly chargerId: string };
      const id = ChargerId(value.chargerId);
      if (!id.ok) {
        invalid++;
        deps.onInvalid?.(`InvalidChargerId: ${JSON.stringify(value.chargerId)}`, m);
        continue;
      }
      const mapped = map(value as never);
      if (mapped.kind === 'Invalid') {
        invalid++;
        deps.onInvalid?.(mapped.reason, m);
        continue;
      }
      const list = byCharger.get(id.value) ?? [];
      list.push(mapped.input);
      byCharger.set(id.value, list);
    }
    let emitted = 0;
    let late = 0;
    let refused = 0;
    for (const [chargerId, inputs] of byCharger) {
      const r = await deps.apply({ chargerId, inputs });
      if (!r.ok) throw new Error(`StationPayments ${chargerId} was saved by another writer`);
      emitted += r.value.emitted;
      late += r.value.late;
      refused += r.value.refused;
    }
    return { emitted, invalid, chargers: byCharger.size, late, refused };
  };

/** Inbound adapter for `payment-events.v1`: the money. A payment source added later still reads. */
export const createPaymentEventsHandler = handler('payment-events.v1', toPaymentInput);
/** Inbound adapter for `attempts.v1`: what each driver's attempt came to. */
export const createPaymentAttemptsHandler = handler('attempts.v1', toAttemptInput);
/** Inbound adapter for `sessions.v1`: when delivery ended, and how much was delivered. */
export const createPaymentSessionsHandler = handler('sessions.v1', toSessionInput);
