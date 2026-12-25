import { type Brand, err, ok, type Result } from '@csp/shared-kernel';

/**
 * A currency code in the shape of ISO 4217: three capital letters. Membership of the ISO list isn't
 * checked; a fact whose currency isn't its hold's is evidence, not money.
 */
export type Currency = Brand<string, 'Currency'>;
export type InvalidMoney =
  | { readonly kind: 'InvalidCurrency'; readonly value: unknown }
  | { readonly kind: 'InvalidAmount'; readonly value: unknown };

export const Currency = (raw: unknown): Result<Currency, InvalidMoney> =>
  typeof raw === 'string' && /^[A-Z]{3}$/.test(raw)
    ? ok(raw as Currency)
    : err({ kind: 'InvalidCurrency', value: raw });

/**
 * The most one payment fact may move, in minor units: ten million in major units, far above any
 * charge. With at most `MAX_FACTS_PER_HOLD` facts a hold's sums stay below 10^12, so they are exact.
 */
export const MAX_AMOUNT_MINOR = 1_000_000_000;

/**
 * An amount in minor units (cents, pence): a whole number from 0 to `MAX_AMOUNT_MINOR`. Money is
 * never a float here, so sums are exact and conservation can be checked with `===`.
 */
export const minorUnits = (raw: unknown): Result<number, InvalidMoney> =>
  typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= MAX_AMOUNT_MINOR
    ? ok(raw)
    : err({ kind: 'InvalidAmount', value: raw });

/**
 * A sum of money across holds (a read-side total), checked: past `Number.MAX_SAFE_INTEGER` it
 * throws rather than return a rounded amount.
 */
export const sumMinor = (a: number, b: number): number => {
  const s = a + b;
  if (!Number.isSafeInteger(s))
    throw new RangeError(`a money total passed ${Number.MAX_SAFE_INTEGER} minor units`);
  return s;
};

/** A database sum (Postgres `numeric` as text) as a number, exactly, or a RangeError. */
export const exactMinor = (text: string): number => {
  const n = BigInt(text);
  if (n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError(`a money total of ${text} minor units can't be represented exactly`);
  return Number(n);
};
