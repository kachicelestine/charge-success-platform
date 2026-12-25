import type { Instant } from '@csp/shared-kernel';
import { byCode, type PaymentFact } from './facts.ts';
import type { Currency } from './money.ts';

/**
 * One hold at the provider: every fact with its `paymentRef`, once each, in time order (ties by
 * ID). Everything about it is derived from that set (spec §4), so a duplicate or a reordering of
 * the facts can't change it.
 */
export type Hold = {
  readonly paymentRef: string;
  readonly facts: readonly PaymentFact[];
  /** Whether the hold has been checked at least once (its deadline passed, or a flush). */
  readonly checked: boolean;
};

export type HoldTotals = {
  readonly currency: Currency;
  readonly authorised: number;
  readonly captured: number;
  readonly released: number;
  readonly refunded: number;
  readonly open: number;
  /** Captured beyond everything authorised: the money a driver never agreed to. */
  readonly excess: number;
  /** Captured and released beyond everything authorised: what makes conservation exact. */
  readonly overrun: number;
};

const byTimeThenId = (a: PaymentFact, b: PaymentFact) => a.at - b.at || byCode(a.id, b.id);

export const newHold = (f: PaymentFact): Hold => ({ paymentRef: f.paymentRef, facts: [f], checked: false });

/** Adds a fact in order. A fact whose ID the hold already has returns null: it was a duplicate. */
export const addFact = (h: Hold, f: PaymentFact): Hold | null => {
  if (h.facts.some((x) => x.id === f.id)) return null;
  return { ...h, facts: [...h.facts, f].sort(byTimeThenId) };
};

/** The earliest `HoldPlaced`, which names the hold's EVSE, token and currency. */
export const placement = (h: Hold): PaymentFact | null =>
  h.facts.find((f) => f.type === 'HoldPlaced') ?? null;

/** When the hold was placed, or, until its `HoldPlaced` arrives, its earliest fact. */
export const anchorOf = (h: Hold): Instant => (placement(h) ?? (h.facts[0] as PaymentFact)).at;

/** The hold's currency: its placement's, or else its earliest fact's. */
export const currencyOf = (h: Hold): Currency => (placement(h) ?? (h.facts[0] as PaymentFact)).currency;

/** Facts counted in the sums: those in the hold's currency. The rest are evidence only. */
export const countedFacts = (h: Hold): readonly PaymentFact[] => {
  const c = currencyOf(h);
  return h.facts.filter((f) => f.currency === c);
};

/**
 * The hold in money, from its facts dated no later than `asOf` (all of them when omitted).
 * Conservation: authorised + overrun = captured + released + open, always.
 */
export const totals = (h: Hold, asOf?: Instant): HoldTotals => {
  let authorised = 0;
  let captured = 0;
  let released = 0;
  let refunded = 0;
  for (const f of countedFacts(h)) {
    if (asOf !== undefined && f.at > asOf) continue;
    if (f.type === 'HoldPlaced' || f.type === 'HoldIncreased') authorised += f.amountMinor;
    else if (f.type === 'Captured') captured += f.amountMinor;
    else if (f.type === 'HoldReleased') released += f.amountMinor;
    else refunded += f.amountMinor;
  }
  return {
    currency: currencyOf(h),
    authorised,
    captured,
    released,
    refunded,
    open: Math.max(0, authorised - captured - released),
    excess: Math.max(0, captured - authorised),
    overrun: Math.max(0, captured + released - authorised),
  };
};

/** The latest fact time: how recent the hold's money movement is. */
export const lastFactAt = (h: Hold): Instant => (h.facts[h.facts.length - 1] as PaymentFact).at;
