import type { ContractValidator, Topic } from '@csp/event-contracts';
import { ChargerId } from '@csp/shared-kernel';
import type { AssurePayments } from '../../application/commands/assure-payments.ts';
import type { ConcurrencyConflict } from '../../application/ports/payments-store.ts';
import type { PaymentInput } from '../../domain/station-payments.ts';
import { type Mapped, toAttemptInput, toPaymentInput, toSessionInput } from './mappers.ts';

type UseCase = (
  cmd: AssurePayments,
) => Promise<{ ok: true; value: { emitted: number } } | { ok: false; error: ConcurrencyConflict }>;

export type InboundMessage = { readonly key: string | null; readonly value: string };
type Deps = {
  readonly apply: UseCase;
  readonly contracts: ContractValidator;
  readonly onInvalid?: (reason: string, message: InboundMessage) => void;
};

/**
 * Validate against the contract, map, group by station in order, apply once per station. A tolerant
 * handler lets through values an extensible enum doesn't list yet (a new payment source).
 */
const handler =
  <T extends Topic>(topic: T, map: (value: never) => Mapped, opts: { readonly tolerant?: boolean } = {}) =>
  (deps: Deps) =>
  async (messages: readonly InboundMessage[]) => {
    const byCharger = new Map<string, PaymentInput[]>();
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
      const checked =
        opts.tolerant === true ? deps.contracts.read(topic, json) : deps.contracts.check(topic, json);
      if (!checked.ok) {
        invalid++;
        deps.onInvalid?.(checked.error.errors.join('; '), m);
        continue;
      }
      const value = checked.value as { readonly chargerId: string };
      const mapped = map(value as never);
      if (mapped.kind === 'Invalid') {
        invalid++;
        deps.onInvalid?.(mapped.reason, m);
        continue;
      }
      const list = byCharger.get(value.chargerId) ?? [];
      list.push(mapped.input);
      byCharger.set(value.chargerId, list);
    }
    let emitted = 0;
    for (const [raw, inputs] of byCharger) {
      const id = ChargerId(raw);
      if (!id.ok) continue;
      const r = await deps.apply({ chargerId: id.value, inputs });
      if (!r.ok) throw new Error(`StationPayments ${raw} was saved by another writer`);
      emitted += r.value.emitted;
    }
    return { emitted, invalid, chargers: byCharger.size };
  };

/** Inbound adapter for `payment-events.v1`: the money. Tolerant: a payment source added later still reads. */
export const createPaymentEventsHandler = handler('payment-events.v1', toPaymentInput, { tolerant: true });
/** Inbound adapter for `attempts.v1`: what each driver's attempt came to. */
export const createPaymentAttemptsHandler = handler('attempts.v1', toAttemptInput);
/** Inbound adapter for `sessions.v1`: when delivery ended, and how much was delivered. */
export const createPaymentSessionsHandler = handler('sessions.v1', toSessionInput);
