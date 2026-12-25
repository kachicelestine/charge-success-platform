import { type Brand, err, ok, type Result } from '@csp/shared-kernel';

/** An ISO 4217 currency code: three capital letters. */
export type Currency = Brand<string, 'Currency'>;
export type InvalidMoney =
  | { readonly kind: 'InvalidCurrency'; readonly value: unknown }
  | { readonly kind: 'InvalidAmount'; readonly value: unknown };

export const Currency = (raw: unknown): Result<Currency, InvalidMoney> =>
  typeof raw === 'string' && /^[A-Z]{3}$/.test(raw)
    ? ok(raw as Currency)
    : err({ kind: 'InvalidCurrency', value: raw });

/**
 * An amount in minor units (cents, pence): a whole, non-negative, safe integer. Money is never a
 * float here, so sums are exact and conservation can be checked with `===`.
 */
export const minorUnits = (raw: unknown): Result<number, InvalidMoney> =>
  typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0
    ? ok(raw)
    : err({ kind: 'InvalidAmount', value: raw });
