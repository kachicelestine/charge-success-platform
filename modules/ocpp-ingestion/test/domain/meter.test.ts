import { offlineCharger, type SimVersion } from '@csp/testing';
import { describe, expect, it } from 'vitest';
import { readMeterValue } from '../../src/domain/meter.ts';
import { run } from '../support.ts';

const START = '2026-01-05T08:00:00.000Z';

describe('readMeterValue: Power.Offered, the most the charger offered the car', () => {
  it('reads OCPP 1.6 string values with a unit, and skips a reading for one phase', () => {
    const reading = readMeterValue({
      timestamp: START,
      sampledValue: [
        { value: '7000', measurand: 'Power.Offered', unit: 'W', phase: 'L1' },
        { value: '22.5', measurand: 'Power.Offered', unit: 'kW' },
        { value: '11.0', measurand: 'Power.Active.Import', unit: 'kW' },
      ],
    });
    expect(reading).toMatchObject({ powerOfferedW: 22_500, powerW: 11_000 });
  });

  it('reads OCPP 2.0.1 numbers with unitOfMeasure and its multiplier', () => {
    const offered = (unitOfMeasure: object) =>
      readMeterValue({
        timestamp: START,
        sampledValue: [{ value: 50, measurand: 'Power.Offered', unitOfMeasure }],
      }).powerOfferedW;
    expect(offered({ unit: 'kW' })).toBe(50_000);
    expect(offered({ unit: 'W', multiplier: 3 })).toBe(50_000);
  });

  it('leaves it null when the charger does not send it, so no reading is never zero power', () => {
    const reading = readMeterValue({
      timestamp: START,
      sampledValue: [{ value: '1200', measurand: 'Energy.Active.Import.Register', unit: 'Wh' }],
    });
    expect(reading).toMatchObject({ energyWh: 1_200, powerOfferedW: null });
  });

  it.each<SimVersion>(['1.6', '2.0.1'])('carries it onto MeterSampled in OCPP %s', async (version) => {
    const sim = offlineCharger({ chargerId: 'CP-OFFER', version, start: START });
    const c = sim.charger;
    await c.connect();
    await c.boot();
    await c.status(1, 'Preparing');
    await c.authorize('TAG-1');
    await c.startTransaction(1, 'TAG-1', 0);
    c.advance(60_000);
    await c.meter(1, { energyWh: 400, powerW: 24_000, offeredW: 30_000 });
    await c.meter(1, { energyWh: 800, powerW: 24_000 });
    const { events } = run('CP-OFFER', sim.recorder.records);
    // 2.0.1 also samples the start register when the transaction opens: the last two are ours.
    const samples = events.flatMap((e) => (e.type === 'MeterSampled' ? [e.data] : [])).slice(-2);
    expect(samples.map((s) => [s.powerW, s.powerOfferedW])).toEqual([
      [24_000, 30_000],
      [24_000, null],
    ]);
  });
});
