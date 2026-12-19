import type { Brand } from './brand.ts';

/** Energy in watt-hours. OCPP meters report Wh or kWh; adapters normalise to Wh. */
export type Energy = Brand<number, 'EnergyWh'>;
/** Power in watts. */
export type Power = Brand<number, 'PowerW'>;
/** Voltage in volts. */
export type Voltage = Brand<number, 'VoltageV'>;

const finite = (n: number, unit: string): number => {
  if (!Number.isFinite(n)) throw new RangeError(`${unit} must be finite, got ${n}`);
  return n;
};

export const Energy = {
  wh: (wh: number): Energy => finite(wh, 'Energy') as Energy,
  kwh: (kwh: number): Energy => finite(kwh * 1_000, 'Energy') as Energy,
  zero: 0 as Energy,
  add: (a: Energy, b: Energy): Energy => (a + b) as Energy,
  toKwh: (e: Energy): number => e / 1_000,
} as const;

export const Power = {
  w: (w: number): Power => finite(w, 'Power') as Power,
  kw: (kw: number): Power => finite(kw * 1_000, 'Power') as Power,
} as const;

export const Voltage = {
  v: (v: number): Voltage => finite(v, 'Voltage') as Voltage,
} as const;
