import { isObj, list, num, obj, str } from './read.ts';

export type MeterReading = {
  readonly timestamp: string | null;
  readonly energyWh: number | null;
  readonly powerW: number | null;
  /** Power.Offered: the most the charger offered the car, whatever the car drew. */
  readonly powerOfferedW: number | null;
  readonly voltageV: number | null;
  readonly socPercent: number | null;
};

const ENERGY = 'Energy.Active.Import.Register';

/** Scales a reading to base units (Wh, W, V). 1.6 sends `unit`, 2.0.1 sends `unitOfMeasure.{unit,multiplier}`. */
const scale = (value: number, unit: string | null, multiplier: number | null): number => {
  const m = multiplier === null ? 1 : 10 ** multiplier;
  const k = unit === 'kWh' || unit === 'kW' || unit === 'kvarh' ? 1_000 : 1;
  return value * m * k;
};

/**
 * Reads one OCPP MeterValue (1.6 or 2.0.1). Energy is the total import register, and power drawn and
 * power offered are totals too: a reading with a phase is skipped for all three. Voltage is the lowest
 * phase voltage, because under-voltage detection needs the worst phase.
 */
export const readMeterValue = (mv: unknown): MeterReading => {
  let energyWh: number | null = null;
  let powerW: number | null = null;
  let powerOfferedW: number | null = null;
  let voltageV: number | null = null;
  let socPercent: number | null = null;
  for (const sv of list(mv, 'sampledValue')) {
    if (!isObj(sv)) continue;
    const raw = typeof sv['value'] === 'string' ? Number.parseFloat(sv['value']) : num(sv, 'value');
    if (raw === null || !Number.isFinite(raw)) continue;
    const measurand = str(sv, 'measurand') ?? ENERGY;
    const uom = obj(sv, 'unitOfMeasure');
    const unit = str(sv, 'unit') ?? (uom ? str(uom, 'unit') : null);
    const multiplier = uom ? num(uom, 'multiplier') : null;
    const phase = str(sv, 'phase');
    const value = scale(raw, unit, multiplier);
    if (measurand === ENERGY && phase === null) energyWh = value;
    else if (measurand === 'Power.Active.Import' && phase === null) powerW = value;
    else if (measurand === 'Power.Offered' && phase === null) powerOfferedW = value;
    else if (measurand === 'Voltage') voltageV = voltageV === null ? value : Math.min(voltageV, value);
    else if (measurand === 'SoC') socPercent = value;
  }
  return { timestamp: str(mv, 'timestamp'), energyWh, powerW, powerOfferedW, voltageV, socPercent };
};
