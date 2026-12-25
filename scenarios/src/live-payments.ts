import type { PaymentEventV1 } from '@csp/event-contracts';
import { type ChargerTransport, offlineCharger } from '@csp/testing';
import { type ManifestEntry, planFleet, playCharger } from './fleet.ts';
import { type PaymentEntry, simulatePayments, type Webhook } from './payments.ts';
import type { ScenarioSpec } from './spec.ts';

/**
 * Card payments in a live run (simulated data). The simulated provider stands where a provider's
 * webhook receiver will: it publishes `payment-events.v1` straight to Kafka, keyed by station, with
 * tokens hashed as live ingestion hashes them (payment-assurance spec §9).
 *
 * A live run plays a fortnight in seconds, so webhooks can't wait for wall-clock time. Each one goes
 * out when its charger's simulated clock passes its delivery time, just before the charger's next
 * CALL: the order the offline pipeline delivers them in (`deliverAmong`). The run records how many
 * CALLs each webhook followed, so verification replays the stored frames and the webhooks in the
 * order they were sent (`deliveryOrder` in `evidence-replay.ts`).
 */

/** One webhook as a live run published it: after how many of its charger's CALLs. */
export type PublishedWebhook = { readonly afterCalls: number; readonly event: PaymentEventV1 };

/** One charger's planned payments, and the intents they were drawn from. */
export type PlannedPayments = {
  readonly webhooks: readonly Webhook[];
  readonly ledger: readonly PaymentEntry[];
  readonly manifest: readonly ManifestEntry[];
};

/**
 * The token pepper the Docker stack uses when `TOKEN_PEPPER` isn't set (`infra/compose/compose.yaml`):
 * a development value, not a secret. A run against a stack with its own pepper must be given it.
 */
export const DEV_TOKEN_PEPPER = 'dev-only-pepper-not-a-secret';

/**
 * Each charger's webhooks and ledger for a scenario, from the same deterministic play the live run
 * makes: the fleet's intents don't depend on the transport, so the provider's draws come out the same.
 */
export const planPayments = async (
  spec: ScenarioSpec,
  hashToken: (raw: string) => string,
): Promise<ReadonlyMap<string, PlannedPayments>> => {
  const out = new Map<string, PlannedPayments>();
  if (!spec.payments) return out;
  for (const plan of planFleet(spec)) {
    const sim = offlineCharger({ chargerId: plan.chargerId, version: plan.version, start: spec.start });
    const played = await playCharger(spec, plan, sim.charger);
    const paid = simulatePayments(spec.payments, plan.seed, plan.chargerId, played.manifest, hashToken);
    out.set(plan.chargerId, { ...paid, manifest: played.manifest });
  }
  return out;
};

/**
 * A charger's transport that publishes its webhooks as its clock passes them: before each CALL,
 * every webhook delivered before the charger's current time. `drain` publishes the rest once the
 * charger is done. `webhooks` must be in delivery order, as `simulatePayments` returns them.
 */
export const withWebhooks = (
  inner: ChargerTransport & { readonly sent: () => number },
  now: () => number,
  webhooks: readonly Webhook[],
  publish: (events: readonly PaymentEventV1[]) => Promise<void>,
): ChargerTransport & {
  readonly drain: () => Promise<void>;
  readonly published: () => readonly PublishedWebhook[];
} => {
  let next = 0;
  const out: PublishedWebhook[] = [];
  const release = async (before: number) => {
    const due: PaymentEventV1[] = [];
    for (let w = webhooks[next]; w && Date.parse(w.deliveredAt) < before; w = webhooks[++next])
      due.push(w.event);
    if (due.length === 0) return;
    const afterCalls = inner.sent();
    await publish(due);
    for (const event of due) out.push({ afterCalls, event });
  };
  return {
    open: () => inner.open(),
    close: (code, reason) => inner.close(code, reason),
    async call(messageId, action, payload) {
      await release(now());
      return inner.call(messageId, action, payload);
    },
    drain: () => release(Number.POSITIVE_INFINITY),
    published: () => out,
  };
};
