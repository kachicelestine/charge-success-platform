/**
 * What a scenario asks of the simulated payment provider (`payments.ts`). It sits apart from the
 * provider so that `spec.ts` can name it without importing the fleet the provider reads.
 */

/** What a provider or its integration can get wrong. One per card payment at most. */
export const PROVIDER_FAULTS = [
  /** The driver's card was held twice for one charge (a retried terminal, an app and a tap). */
  'doubleTap',
  /** Money was captured for an attempt that delivered nothing. */
  'chargedForNothing',
  /** More was captured than the card agreed to, with no incremental authorisation. */
  'overCapture',
  /** The price was captured and the rest of the hold never released. */
  'neverReleased',
  /** The card was approved but the answer never reached the charger; the hold stayed. */
  'paymentTimeout',
] as const;
export type PaymentFault = (typeof PROVIDER_FAULTS)[number];

export type PaymentsSpec = {
  /** ISO 4217. */
  readonly currency: string;
  /** What a terminal holds before charging, in minor units. */
  readonly holdMinor: number;
  /** The ad hoc price per kWh, in minor units: AFIR Art. 5(4) prices ad hoc charging per kWh. */
  readonly pricePerKwhMinor: number;
  /** Share of drivers who pay by card at the charger. The rest pay by app or contract: no hold. */
  readonly cardShare: number;
  /** Probability per card payment of each fault, drawn only where the fault can happen. */
  readonly faults: Readonly<Partial<Record<PaymentFault, number>>>;
  /** Probability that a webhook is delivered twice, and that a charge's hold is raised mid-session. */
  readonly noise: { readonly duplicate: number; readonly increase: number };
};
