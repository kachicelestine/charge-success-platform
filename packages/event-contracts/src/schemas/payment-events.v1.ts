import { type JsonSchema, lit, nat, nint, nstr, obj, oneOfStr, str, time, union } from './builders.ts';

/** An amount in minor units (cents, pence) of an ISO 4217 currency. Never a float. */
const money = { amountMinor: nat, currency: str };

const envelope = {
  /** The provider's event ID: the deduplication key. */
  id: str,
  chargerId: str,
  occurredAt: time,
  source: oneOfStr(['simulated', 'provider-webhook', 'ocpp-settlement'], true),
  paymentRef: str,
};

/**
 * Topic `payment-events.v1`, key = chargerId. Written by a payment feed adapter (the anti-corruption
 * layer in front of a payment provider; in this repo the simulated provider). Read by
 * payment-assurance. Spec: docs/specs/payment-assurance.md §3.
 */
export const PaymentEventsV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/payment-events.v1.json',
  title: 'payment-events.v1',
  description:
    'Payment facts for card payments at chargers: a hold placed, increased, captured, released or ' +
    'refunded. Minor units with an ISO 4217 currency. No card data. Facts may arrive duplicated and ' +
    'out of order; consumers deduplicate on id.',
  ...union([
    obj({ ...envelope, type: lit('HoldPlaced'), evseId: nint, tokenHash: nstr, ...money }),
    obj({ ...envelope, type: lit('HoldIncreased'), ...money }),
    obj({ ...envelope, type: lit('Captured'), ...money }),
    obj({ ...envelope, type: lit('HoldReleased'), ...money }),
    obj({ ...envelope, type: lit('Refunded'), ...money }),
  ]),
};
