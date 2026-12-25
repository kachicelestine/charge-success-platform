import type { PaymentEventV1 } from '@csp/event-contracts';
import { fnv1a64, seededRng } from '@csp/shared-kernel';
import { type Behavior, EXPECTED, STARTS_TRANSACTION } from '@csp/testing';
import type { ManifestEntry } from './fleet.ts';
import { type PaymentFault, type PaymentsSpec, PROVIDER_FAULTS } from './payments-spec.ts';

/**
 * A simulated card-payment provider (simulated data): the first source of `payment-events.v1`
 * (payment-assurance spec §9). For each driver who pays by card it places a hold when they tap,
 * and settles it after they leave: the price of the energy delivered is captured, and the rest is
 * released. Some payments it gets wrong on purpose. Which ones, and how, it records in its ledger,
 * and only the verifier reads the ledger against the hidden labels (`ground-truth/payments.ts`).
 * The facts carry none of it: payment references are opaque, and webhooks arrive late and
 * duplicated, as real ones do.
 */

export { type PaymentFault, type PaymentsSpec, PROVIDER_FAULTS } from './payments-spec.ts';

/**
 * One hold as the provider handled it: the payment manifest. Simulation truth for the verifier;
 * the pipeline never sees it.
 */
export type PaymentEntry = {
  readonly chargerId: string;
  readonly evseId: number;
  readonly paymentRef: string;
  /** The behaviour the hold paid for, and when it began. */
  readonly behavior: Behavior;
  readonly from: string;
  /** What the provider got wrong on this hold, or null when it settled it right. */
  readonly fault: PaymentFault | null;
  readonly authorisedMinor: number;
  readonly capturedMinor: number;
  readonly releasedMinor: number;
};

/** One webhook delivery: a fact, and when it reached the platform (a redelivery repeats the fact). */
export type Webhook = { readonly deliveredAt: string; readonly event: PaymentEventV1 };

const SEC = 1_000;
const MIN = 60_000;

/** Cards the provider declined: the driver tapped, and no money was held. */
const DECLINED: ReadonlySet<Behavior> = new Set<Behavior>(['authRejected', 'tapRejectedThenPlug']);

/** Whether the attempt a hold pays for fails: the last one the behaviour makes (simulation truth). */
const fails = (b: Behavior): boolean => EXPECTED[b].at(-1)?.status === 'Failed';

/** What the provider captures for the energy an intent delivered, in minor units. */
const priceOf = (spec: PaymentsSpec, wh: number): number => Math.round((wh * spec.pricePerKwhMinor) / 1_000);

/** Where a fault can happen at all, and leave money a finding can name. */
const applies = (spec: PaymentsSpec, f: PaymentFault, m: ManifestEntry): boolean => {
  switch (f) {
    case 'doubleTap':
      return STARTS_TRANSACTION.has(m.behavior);
    case 'chargedForNothing':
      return m.energyWh === 0 && fails(m.behavior) && m.behavior !== 'authTimeout';
    case 'overCapture':
      return m.energyWh > 0;
    case 'neverReleased':
      // Something must be left to release: a charge whose price takes the whole hold leaves none.
      return m.behavior !== 'authTimeout' && priceOf(spec, m.energyWh) < spec.holdMinor;
    case 'paymentTimeout':
      return m.behavior === 'authTimeout';
  }
};

type Fact = {
  readonly type: PaymentEventV1['type'];
  readonly paymentRef: string;
  readonly at: number;
  readonly amountMinor: number;
  readonly evseId?: number;
  readonly tokenHash?: string;
};

/**
 * Plays one charger's card payments for the intents in its run manifest. Deterministic: every draw
 * comes from the charger's seed. Returns the webhooks in the order they are delivered, and the ledger.
 */
export const simulatePayments = (
  spec: PaymentsSpec,
  chargerSeed: number,
  chargerId: string,
  manifest: readonly ManifestEntry[],
  hashToken: (raw: string) => string,
): { readonly webhooks: readonly Webhook[]; readonly ledger: readonly PaymentEntry[] } => {
  const rng = seededRng(chargerSeed ^ 0x1b873593);
  const ledger: PaymentEntry[] = [];
  const facts: Fact[] = [];
  let holds = 0;
  const nextRef = () => `pay_${fnv1a64(`${chargerSeed}:${chargerId}:${++holds}`)}`;

  for (const m of manifest) {
    if (m.chargerId !== chargerId || m.token === null || DECLINED.has(m.behavior)) continue;
    if (rng.next() >= spec.cardShare) continue; // paid by app or contract
    const fault = pickFault(spec, m, rng.next());
    const ref = nextRef();
    const tokenHash = hashToken(m.token);
    const placedAt = Date.parse(m.from) + rng.int(0, 20) * SEC;
    const settledAt = Date.parse(m.to) + rng.int(1, 5) * MIN;
    facts.push({
      type: 'HoldPlaced',
      paymentRef: ref,
      at: placedAt,
      amountMinor: spec.holdMinor,
      evseId: m.evseId,
      tokenHash,
    });
    let authorised = spec.holdMinor;
    if (fault === null && STARTS_TRANSACTION.has(m.behavior) && rng.next() < spec.noise.increase) {
      const more = rng.int(10, 30) * 100;
      facts.push({ type: 'HoldIncreased', paymentRef: ref, at: placedAt + 2 * MIN, amountMinor: more });
      authorised += more;
    }
    const cost = Math.min(priceOf(spec, m.energyWh), authorised);
    let captured = 0;
    let released = 0;
    switch (fault) {
      case 'chargedForNothing':
        captured = Math.round(spec.holdMinor / 5);
        released = authorised - captured;
        break;
      case 'overCapture':
        captured = authorised + rng.int(1, 20) * 100;
        break;
      case 'neverReleased':
        captured = cost;
        break;
      case 'paymentTimeout':
        break;
      default: // settled right, the first hold of a double tap included
        captured = m.behavior === 'authTimeout' ? 0 : cost;
        released = authorised - captured;
    }
    if (captured > 0) facts.push({ type: 'Captured', paymentRef: ref, at: settledAt, amountMinor: captured });
    if (released > 0)
      facts.push({ type: 'HoldReleased', paymentRef: ref, at: settledAt, amountMinor: released });
    const entry = { chargerId, evseId: m.evseId, behavior: m.behavior, from: m.from };
    ledger.push({
      ...entry,
      paymentRef: ref,
      fault: fault === 'doubleTap' ? null : fault,
      authorisedMinor: authorised,
      capturedMinor: captured,
      releasedMinor: released,
    });
    if (fault === 'doubleTap') {
      const second = nextRef();
      facts.push({
        type: 'HoldPlaced',
        paymentRef: second,
        at: placedAt + rng.int(5, 30) * SEC,
        amountMinor: spec.holdMinor,
        evseId: m.evseId,
        tokenHash,
      });
      ledger.push({
        ...entry,
        paymentRef: second,
        fault,
        authorisedMinor: spec.holdMinor,
        capturedMinor: 0,
        releasedMinor: 0,
      });
    }
  }

  // Webhooks: up to three minutes late, some twice. Delivered in the order they arrive.
  const delivered: { readonly at: number; readonly n: number; readonly event: PaymentEventV1 }[] = [];
  facts.forEach((f, i) => {
    const event = toEvent(spec, chargerId, f, `evt_${fnv1a64(`${f.paymentRef}:${i}`)}`);
    const at = f.at + rng.int(0, 180) * SEC;
    delivered.push({ at, n: delivered.length, event });
    if (rng.next() < spec.noise.duplicate)
      delivered.push({ at: at + rng.int(10, 600) * SEC, n: delivered.length, event });
  });
  delivered.sort((a, b) => a.at - b.at || a.n - b.n);
  return {
    webhooks: delivered.map((d) => ({ deliveredAt: new Date(d.at).toISOString(), event: d.event })),
    ledger,
  };
};

/** At most one fault per payment: the first whose cumulative probability covers the draw. */
const pickFault = (spec: PaymentsSpec, m: ManifestEntry, draw: number): PaymentFault | null => {
  let r = draw;
  for (const f of PROVIDER_FAULTS) {
    const p = spec.faults[f] ?? 0;
    if (!applies(spec, f, m)) continue;
    if (r < p) return f;
    r -= p;
  }
  return null;
};

const toEvent = (spec: PaymentsSpec, chargerId: string, f: Fact, id: string): PaymentEventV1 => {
  const envelope = {
    id,
    chargerId,
    occurredAt: new Date(f.at).toISOString(),
    source: 'simulated' as const,
    paymentRef: f.paymentRef,
    amountMinor: f.amountMinor,
    currency: spec.currency,
  };
  return f.type === 'HoldPlaced'
    ? { ...envelope, type: 'HoldPlaced', evseId: f.evseId ?? null, tokenHash: f.tokenHash ?? null }
    : { ...envelope, type: f.type };
};
