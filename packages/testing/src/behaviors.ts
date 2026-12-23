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
};

const MIN = 60_000;

/** State a behaviour needs across calls: the connector's cumulative meter register. */
export type BehaviorContext = { meterWh: number; n: number };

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
  const whPerMin = (powerW / 60) | 0;
  for (let m = 0; m < minutes; m++) {
    c.advance(MIN);
    ctx.meterWh += whPerMin;
    await c.meter(evse, { energyWh: ctx.meterWh, powerW, voltageV: 230 });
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
  ctx.meterWh += 100;
  await c.meter(evse, { energyWh: ctx.meterWh, powerW: 12_000, voltageV });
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

export const perform = async (
  c: VirtualCharger,
  evse: number,
  b: Behavior,
  ctx: BehaviorContext,
): Promise<void> => {
  ctx.n += 1;
  const token = `TAG-${c.id}-${ctx.n}`;
  switch (b) {
    case 'success':
      await c.status(evse, 'Preparing');
      c.advance(20_000);
      await c.authorize(token);
      await charge(c, evse, ctx, token, 6, 48_000);
      await finish(c, evse, ctx);
      return;
    case 'tapFirstSuccess':
      await c.authorize(token);
      c.advance(40_000);
      await c.status(evse, 'Preparing');
      await charge(c, evse, ctx, token, 5, 48_000);
      await finish(c, evse, ctx);
      return;
    case 'authRejected':
      await c.status(evse, 'Preparing');
      c.advance(20_000);
      await c.authorize(`BLOCKED-${ctx.n}`);
      c.advance(30_000);
      await c.status(evse, 'Available');
      return;
    case 'tapRejectedThenPlug':
      await c.authorize(`INVALID-${ctx.n}`);
      c.advance(20_000);
      await c.status(evse, 'Preparing');
      c.advance(30_000);
      await c.status(evse, 'Available');
      return;
    case 'authTimeout':
      await c.status(evse, 'Preparing');
      c.advance(10_000);
      await c.authorize(`NORESP-${ctx.n}`);
      c.advance(90_000);
      await c.status(evse, 'Available');
      return;
    // Evidence twins: a car that never starts its handshake and a charger whose screen froze
    // both look like a plug-in, two quiet minutes and an unplug. One branch, identical frames.
    case 'plugAndLeave':
    case 'chargerScreenFrozen':
      await c.status(evse, 'Preparing');
      c.advance(2 * MIN);
      await c.status(evse, 'Available');
      return;
    case 'connectorFault':
      await c.status(evse, 'Preparing');
      c.advance(15_000);
      await c.authorize(token);
      c.advance(10_000);
      await c.status(evse, 'Faulted', { errorCode: 'ConnectorLockFailure', vendorErrorCode: 'CX001' });
      c.advance(MIN);
      await c.status(evse, 'Available');
      return;
    // Evidence twins: the car's side of the link drops (or the driver unplugs), or the charger's
    // modem drops. Both end as "EV disconnected" a minute in, with no fault. One branch.
    case 'earlyStop':
    case 'chargerCommLost':
      await c.status(evse, 'Preparing');
      await c.authorize(token);
      await c.startTransaction(evse, token, ctx.meterWh);
      await c.status(evse, 'Charging');
      c.advance(30_000);
      ctx.meterWh += 150;
      await c.meter(evse, { energyWh: ctx.meterWh, powerW: 18_000, voltageV: 230 });
      c.advance(30_000);
      await finish(c, evse, ctx, 'EVDisconnected');
      return;
    // Zero energy. In 2.0.1 the charging state says who held it back: the car (SuspendedEV) or
    // the charger (SuspendedEVSE). This 1.6 charger sends no suspended status, so in 1.6 the two
    // are evidence twins.
    case 'noEnergy':
    case 'powerModuleFailure': {
      const suspended = b === 'noEnergy' ? 'EV' : 'EVSE';
      await c.status(evse, 'Preparing');
      await c.authorize(token);
      await c.startTransaction(evse, token, ctx.meterWh);
      for (let m = 0; m < 3; m++) {
        c.advance(MIN);
        await c.meter(evse, { energyWh: ctx.meterWh, powerW: 0, voltageV: 230 }, { suspended });
      }
      await finish(c, evse, ctx, 'Local');
      return;
    }
    case 'retryAfterRejection':
      await perform(c, evse, 'authRejected', ctx);
      c.advance(MIN);
      await perform(c, evse, 'success', ctx);
      ctx.n -= 1; // one composite behaviour
      return;
    // The car's battery management stops drawing and ends the session. 1.6 has no `StoppedByEV`:
    // the evidence there is the SuspendedEV status before the unplug.
    case 'evRefusal':
      await startCharging(c, evse, ctx, token);
      await deliverBriefly(c, evse, ctx);
      await c.status(evse, 'SuspendedEV');
      await c.meter(evse, { energyWh: ctx.meterWh, powerW: 0, voltageV: 230 }, { suspended: 'EV' });
      c.advance(20_000);
      await finish(
        c,
        evse,
        ctx,
        byVersion(c, { v16: 'EVDisconnected', v201: 'StoppedByEV' }),
        'ChargingStateChanged',
      );
      return;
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
      return;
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
      return;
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
