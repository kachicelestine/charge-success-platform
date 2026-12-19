declare const brand: unique symbol;

/** Nominal typing on top of structural TypeScript: a ChargerId is not a SessionId. */
export type Brand<T, B extends string> = T & { readonly [brand]: B };
