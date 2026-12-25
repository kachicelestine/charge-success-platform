import type { PaymentsSpec } from './payments-spec.ts';
import type { ScenarioSpec } from './spec.ts';

/**
 * Card payments through a simulated provider (`payments.ts`). Six drivers in ten pay by card at the
 * charger. The provider gets some payments wrong on purpose, each in one of five ways, and its
 * webhooks arrive late, duplicated and sometimes with a mid-session increase, as real ones do. Every
 * injected fault must be found, and no payment settled right may get a finding (design doc 0002 §7,
 * criterion 7). The hold, price and fault rates are illustrative, not any provider's or operator's.
 * Fixed before measuring.
 */
const CARD_PAYMENTS: PaymentsSpec = {
  currency: 'GBP',
  holdMinor: 5_000,
  pricePerKwhMinor: 79,
  cardShare: 0.6,
  faults: {
    doubleTap: 0.03,
    chargedForNothing: 0.3,
    overCapture: 0.03,
    neverReleased: 0.03,
    paymentTimeout: 0.4,
  },
  noise: { duplicate: 0.1, increase: 0.1 },
};

/**
 * "Your chargers report 99% uptime. Your drivers see 7x%." — the M1 demo. Failure shares are
 * illustrative, shaped after public reliability reporting (e.g. ChargerHelp 2025); they are not data from
 * any operator.
 */
export const BASELINE: ScenarioSpec = {
  name: 'baseline',
  description: 'Reported uptime above 99% while roughly one in four first attempts fails.',
  seed: 42,
  chargers: 40,
  evsesPerCharger: 2,
  share201: 0.5,
  start: '2026-03-02T00:00:00.000Z',
  days: 14,
  driversPerDay: [4, 9],
  behaviors: {
    success: 64,
    tapFirstSuccess: 8,
    authRejected: 6,
    tapRejectedThenPlug: 3,
    authTimeout: 4,
    plugAndLeave: 3,
    connectorFault: 3,
    earlyStop: 4,
    noEnergy: 3,
    retryAfterRejection: 2,
  },
  outage: { weeklyProbability: 0.3, hours: [2, 6] },
  payments: CARD_PAYMENTS,
};

/** A small version of the baseline for fast tests and the live laptop demo. */
export const SMOKE: ScenarioSpec = { ...BASELINE, name: 'smoke', chargers: 6, days: 2 };

/**
 * Every labelled fault, at rates high enough to grade attribution per domain (design doc 0002 §7,
 * criterion 4). Mixed on purpose: four domains, both protocol versions, and evidence twins whose
 * only correct answer is Unknown. The twins are rare, so about 5% of failed attempts must be
 * Unknown: the floor for a correct attribution, below the 10% target. Fixed before measuring.
 */
export const MIXED_FAULTS: ScenarioSpec = {
  ...BASELINE,
  name: 'mixed-faults',
  description:
    'Car, charger, power and service faults, with evidence twins that only Unknown answers correctly.',
  seed: 20,
  behaviors: {
    success: 50,
    tapFirstSuccess: 8,
    // Service
    authRejected: 4,
    tapRejectedThenPlug: 2,
    authTimeout: 4,
    retryAfterRejection: 2,
    // Charger
    connectorFault: 4,
    overheat: 4,
    firmwareCrash: 4,
    powerModuleFailure: 1,
    chargerScreenFrozen: 0.25,
    chargerCommLost: 0.25,
    // Power
    powerLoss: 5,
    undervoltage: 5,
    // Vehicle
    evRefusal: 5,
    noEnergy: 1,
    plugAndLeave: 0.25,
    earlyStop: 0.25,
  },
};

/**
 * Power-limited sites: half the chargers run off an on-site battery behind a small grid connection
 * (`site-battery.ts`), and on about half the days a queue forms. Back-to-back sessions drain a
 * battery: the charger offers less each time, then turns drivers away until it refills. The other
 * half see the same queues at full power, so a falling offer that only battery sites show is the
 * signal, and a queue alone is not. Charger and car faults that look like an empty site in one
 * session (a failed power module, a car that draws nothing) run at the same rates on both halves.
 */
export const POWER_LIMITED: ScenarioSpec = {
  ...BASELINE,
  name: 'power-limited',
  description: 'Battery-buffered chargers drained by queues, beside the same queues at full power.',
  seed: 7,
  chargers: 20,
  behaviors: {
    success: 64,
    tapFirstSuccess: 8,
    authRejected: 4,
    authTimeout: 2,
    connectorFault: 3,
    powerModuleFailure: 4,
    noEnergy: 4,
    evRefusal: 3,
    earlyStop: 2,
    powerLoss: 2,
    undervoltage: 2,
  },
  power: { batteryShare: 0.5, queueDailyProbability: 0.5, queueDrivers: [3, 7] },
};

/**
 * Who pays, measured: the baseline fleet, card payments included, on a seed of its own. The
 * ground-truth spec (§6) reports its figures.
 */
export const PAYMENT_FAULTS: ScenarioSpec = {
  ...BASELINE,
  name: 'payment-faults',
  description: 'Card payments with five kinds of provider fault, among duplicated and late webhooks.',
  seed: 11,
};

export const SCENARIOS: Readonly<Record<string, ScenarioSpec>> = {
  baseline: BASELINE,
  smoke: SMOKE,
  'mixed-faults': MIXED_FAULTS,
  'power-limited': POWER_LIMITED,
  'payment-faults': PAYMENT_FAULTS,
};
