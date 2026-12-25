import type { V16StopReason, V201Reason, V201TriggerReason } from '@csp/ocpp-protocol';
import type { StopReason, VirtualCharger } from './virtual-charger.ts';

/**
 * Driver behaviours: each is ONE real-world driver intent with a known, expected outcome.
 * Property tests generate random sequences of them and assert that the platform counts exactly
 * the expected attempts — the "no double counting" proof — and classifies each one correctly.
 *
 * A behaviour is only what the wire shows. Who was at fault is not here: those labels live with
 * the scenario verifier (`scenarios/src/ground-truth/`), where nothing that infers can read them.
 */
export const BEHAVIORS = [
  'success',
  'tapFirstSuccess',
  'authRejected',
  'tapRejectedThenPlug',
  'authTimeout',
  'plugAndLeave',
  'connectorFault',
  'earlyStop',
  'noEnergy',
  'retryAfterRejection',
  'evRefusal',
  'powerLoss',
  'firmwareCrash',
  'undervoltage',
  'overheat',
  'powerModuleFailure',
  'chargerScreenFrozen',
  'chargerCommLost',
  'siteDepleted',
] as const;
export type Behavior = (typeof BEHAVIORS)[number];

export type ExpectedAttempt = {
  readonly status: 'Succeeded' | 'Failed';
  readonly reason: string | null;
  readonly first: boolean;
};

const failed = (reason: string): readonly ExpectedAttempt[] => [{ status: 'Failed', reason, first: true }];

export const EXPECTED: Readonly<Record<Behavior, readonly ExpectedAttempt[]>> = {
  success: [{ status: 'Succeeded', reason: null, first: true }],
  tapFirstSuccess: [{ status: 'Succeeded', reason: null, first: true }],
  authRejected: failed('AuthorizationRejected'),
  tapRejectedThenPlug: failed('AuthorizationRejected'),
  authTimeout: failed('AuthorizationTimeout'),
  plugAndLeave: failed('NoTransaction'),
  connectorFault: failed('ConnectorFaulted'),
  earlyStop: failed('StoppedBeforeThreshold'),
  noEnergy: failed('NoEnergyDelivered'),
  retryAfterRejection: [
    { status: 'Failed', reason: 'AuthorizationRejected', first: true },
    { status: 'Succeeded', reason: null, first: false },
  ],
  evRefusal: failed('StoppedBeforeThreshold'),
  powerLoss: failed('StationRebooted'),
  firmwareCrash: failed('StationRebooted'),
  undervoltage: failed('ConnectorFaulted'),
  overheat: failed('ConnectorFaulted'),
  powerModuleFailure: failed('NoEnergyDelivered'),
  chargerScreenFrozen: failed('NoTransaction'),
  chargerCommLost: failed('StoppedBeforeThreshold'),
  siteDepleted: failed('NoEnergyDelivered'),
};

/** Behaviours that start a transaction: a charger with nothing to offer turns these drivers away. */
export const STARTS_TRANSACTION: ReadonlySet<Behavior> = new Set<Behavior>([
  'success',
  'tapFirstSuccess',
  'earlyStop',
  'noEnergy',
  'retryAfterRejection',
  'evRefusal',
  'powerLoss',
  'firmwareCrash',
  'undervoltage',
  'overheat',
  'powerModuleFailure',
  'chargerCommLost',
  'siteDepleted',
]);

const MIN = 60_000;

/** The simulated chargers' rating: what they offer a car (Power.Offered) when nothing limits them. */
export const RATED_W = 50_000;

/**
 * Where a charger's power comes from, when something other than its rating limits it (an on-site
 * battery, for example). Without one, a charger offers its rating.
 */
export interface Supply {
  /** What the charger can offer a car right now, in W. */
  offeredW(): number;
  /** A car drew this much power for this long. */
  draw(watts: number, ms: number): void;
}

/**
 * State a behaviour needs across calls: the connector's cumulative meter register, and the supply
 * behind the charger, if one limits it.
 */
export type BehaviorContext = { meterWh: number; n: number; supply?: Supply };

const offered = (ctx: BehaviorContext): number => ctx.supply?.offeredW() ?? RATED_W;

/**
 * Draws up to `wantW` for `ms`, limited by what the charger offers: advances the meter and the
 * supply, and returns the sample to report.
 */
const drawFor = (ctx: BehaviorContext, wantW: number, ms: number, voltageV: number) => {
  const offeredW = offered(ctx);
  const powerW = Math.min(wantW, offeredW);
  ctx.meterWh += Math.round((powerW * ms) / 3_600_000);
  ctx.supply?.draw(powerW, ms);
  return { energyWh: ctx.meterWh, powerW, offeredW, voltageV };
};

/** The reason to send, from each version's own list: 1.6 has no `StoppedByEV` or `PowerQuality`. */
const byVersion = (c: VirtualCharger, r: { readonly v16: V16StopReason; readonly v201: V201Reason }) =>
  c.version === '1.6' ? r.v16 : r.v201;

const charge = async (
  c: VirtualCharger,
  evse: number,
  ctx: BehaviorContext,
  token: string,
  minutes: number,
  powerW: number,
) => {
  await c.startTransaction(evse, token, ctx.meterWh);
  await c.status(evse, 'Charging');
  for (let m = 0; m < minutes; m++) {
    c.advance(MIN);
    await c.meter(evse, drawFor(ctx, powerW, MIN, 230));
  }
};

const finish = async (
  c: VirtualCharger,
  evse: number,
  ctx: BehaviorContext,
  reason: StopReason = 'EVDisconnected',
  trigger?: V201TriggerReason,
) => {
  await c.stopTransaction(evse, ctx.meterWh, reason, trigger);
  await c.status(evse, 'Finishing');
  c.advance(30_000);
  await c.status(evse, 'Available');
};

/** Plug in, tap, start: the opening every mid-session fault below shares. */
const startCharging = async (c: VirtualCharger, evse: number, ctx: BehaviorContext, token: string) => {
  await c.status(evse, 'Preparing');
  c.advance(15_000);
  await c.authorize(token);
  await c.startTransaction(evse, token, ctx.meterWh);
  await c.status(evse, 'Charging');
};

/**
 * 30 s at 12 kW, 100 Wh: under the success policy's 200 Wh and 2 minutes, so the fault that
 * follows fails the attempt. Every mid-session fault uses the same amounts, so nothing but the
 * fault's own evidence tells them apart.
 */
const deliverBriefly = async (c: VirtualCharger, evse: number, ctx: BehaviorContext, voltageV = 230) => {
  c.advance(30_000);
  await c.meter(evse, drawFor(ctx, 12_000, 30_000, voltageV));
};

/** Faults a charger reports mid-session, with the stop reason each version can send. */
const REPORTED_FAULTS = {
  undervoltage: {
    fault: { errorCode: 'UnderVoltage', vendorErrorCode: 'CX006' },
    stop: { v16: 'Other', v201: 'PowerQuality' },
    voltageV: 196, // a 15% sag on 230 V
  },
  overheat: {
    fault: { errorCode: 'HighTemperature', vendorErrorCode: 'CX003' },
    stop: { v16: 'Other', v201: 'Other' },
    voltageV: 230,
  },
} as const;

/**
 * Plays one driver intent. Returns the token the driver presented to pay with (the card or app
 * token the charger authorised, or tried to), or null when none was presented. Simulation truth: a
 * simulated payment provider holds money against it, as a real one holds it against the card.
 */
export const perform = async (
  c: VirtualCharger,
  evse: number,
  b: Behavior,
  ctx: BehaviorContext,
): Promise<string | null> => {
  ctx.n += 1;
  const token = `TAG-${c.id}-${ctx.n}`;
  switch (b) {
    case 'success':
      await c.status(evse, 'Preparing');
      c.advance(20_000);
      await c.authorize(token);
      await charge(c, evse, ctx, token, 6, 48_000);
      await finish(c, evse, ctx);
      return token;
    case 'tapFirstSuccess':
      await c.authorize(token);
      c.advance(40_000);
      await c.status(evse, 'Preparing');
      await charge(c, evse, ctx, token, 5, 48_000);
      await finish(c, evse, ctx);
      return token;
    case 'authRejected':
      await c.status(evse, 'Preparing');
      c.advance(20_000);
      await c.authorize(`BLOCKED-${ctx.n}`);
      c.advance(30_000);
      await c.status(evse, 'Available');
      return `BLOCKED-${ctx.n}`;
    case 'tapRejectedThenPlug':
      await c.authorize(`INVALID-${ctx.n}`);
      c.advance(20_000);
      await c.status(evse, 'Preparing');
      c.advance(30_000);
      await c.status(evse, 'Available');
      return `INVALID-${ctx.n}`;
    case 'authTimeout':
      await c.status(evse, 'Preparing');
      c.advance(10_000);
      await c.authorize(`NORESP-${ctx.n}`);
      c.advance(90_000);
      await c.status(evse, 'Available');
      return `NORESP-${ctx.n}`;
    // Evidence twins: a car that never starts its handshake and a charger whose screen froze
    // both look like a plug-in, two quiet minutes and an unplug. One branch, identical frames.
    case 'plugAndLeave':
    case 'chargerScreenFrozen':
      await c.status(evse, 'Preparing');
      c.advance(2 * MIN);
      await c.status(evse, 'Available');
      return null;
    case 'connectorFault':
      await c.status(evse, 'Preparing');
      c.advance(15_000);
      await c.authorize(token);
      c.advance(10_000);
      await c.status(evse, 'Faulted', { errorCode: 'ConnectorLockFailure', vendorErrorCode: 'CX001' });
      c.advance(MIN);
      await c.status(evse, 'Available');
      return token;
    // Evidence twins: the car's side of the link drops (or the driver unplugs), or the charger's
    // modem drops. Both end as "EV disconnected" a minute in, with no fault. One branch.
    case 'earlyStop':
    case 'chargerCommLost':
      await c.status(evse, 'Preparing');
      await c.authorize(token);
      await c.startTransaction(evse, token, ctx.meterWh);
      await c.status(evse, 'Charging');
      c.advance(30_000);
      await c.meter(evse, drawFor(ctx, 18_000, 30_000, 230));
      c.advance(30_000);
      await finish(c, evse, ctx, 'EVDisconnected');
      return token;
    // Zero energy. In 2.0.1 the charging state says who held it back: the car (SuspendedEV) or
    // the charger (SuspendedEVSE). This 1.6 charger sends no suspended status, so in 1.6 the two
    // are evidence twins.
    //
    // A site with nothing left to give (an on-site battery at its floor) plays the same way as a
    // failed power module, except that the charger offers nothing (Power.Offered 0), where a
    // failed module still offers its rating. One session can't say which: a site cap or a
    // charging limit from the CSMS also offers nothing. What says "depleted" is the sessions
    // before it (`docs/specs/power-signals.md`).
    case 'noEnergy':
    case 'powerModuleFailure':
    case 'siteDepleted': {
      const suspended = b === 'noEnergy' ? 'EV' : 'EVSE';
      await c.status(evse, 'Preparing');
      await c.authorize(token);
      await c.startTransaction(evse, token, ctx.meterWh);
      for (let m = 0; m < 3; m++) {
        c.advance(MIN);
        const offeredW = b === 'siteDepleted' ? 0 : offered(ctx);
        await c.meter(evse, { energyWh: ctx.meterWh, powerW: 0, offeredW, voltageV: 230 }, { suspended });
      }
      await finish(c, evse, ctx, 'Local');
      return token;
    }
    case 'retryAfterRejection': {
      await perform(c, evse, 'authRejected', ctx);
      c.advance(MIN);
      const paid = await perform(c, evse, 'success', ctx);
      ctx.n -= 1; // one composite behaviour
      return paid;
    }
    // The car's battery management stops drawing and ends the session. 1.6 has no `StoppedByEV`:
    // the evidence there is the SuspendedEV status before the unplug.
    case 'evRefusal':
      await startCharging(c, evse, ctx, token);
      await deliverBriefly(c, evse, ctx);
      await c.status(evse, 'SuspendedEV');
      await c.meter(
        evse,
        { energyWh: ctx.meterWh, powerW: 0, offeredW: offered(ctx), voltageV: 230 },
        { suspended: 'EV' },
      );
      c.advance(20_000);
      await finish(
        c,
        evse,
        ctx,
        byVersion(c, { v16: 'EVDisconnected', v201: 'StoppedByEV' }),
        'ChargingStateChanged',
      );
      return token;
    // The station goes dark mid-session and comes back two minutes later: the site's supply was
    // cut, or a watchdog restarted crashed firmware. What tells them apart is the boot reason
    // (2.0.1) and the stop reason (both versions); the timing is the same on purpose.
    case 'powerLoss':
    case 'firmwareCrash': {
      const cut = b === 'powerLoss';
      await startCharging(c, evse, ctx, token);
      await deliverBriefly(c, evse, ctx);
      await c.disconnect(1006, ''); // no close frame: the link just dies
      c.advance(2 * MIN);
      await c.connect();
      await c.boot(cut ? 'PowerUp' : 'Watchdog');
      await c.status(evse, 'Finishing');
      await c.stopTransaction(evse, ctx.meterWh, cut ? 'PowerLoss' : 'Reboot', 'AbnormalCondition');
      c.advance(30_000);
      await c.status(evse, 'Available');
      return token;
    }
    case 'undervoltage':
    case 'overheat': {
      const f = REPORTED_FAULTS[b];
      await startCharging(c, evse, ctx, token);
      await deliverBriefly(c, evse, ctx, f.voltageV);
      await c.status(evse, 'Faulted', f.fault);
      await c.stopTransaction(evse, ctx.meterWh, byVersion(c, f.stop), 'AbnormalCondition');
      c.advance(MIN);
      await c.status(evse, 'Available');
      return token;
    }
  }
};

/** Quiet time between drivers, with a clock-aligned reading so event time moves on. */
export const idle = async (
  c: VirtualCharger,
  evse: number,
  ctx: BehaviorContext,
  minutes: number,
): Promise<void> => {
  c.advance(minutes * MIN);
  await c.clockAligned(evse, ctx.meterWh);
};
