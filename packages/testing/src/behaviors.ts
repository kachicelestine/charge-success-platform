import type { VirtualCharger } from './virtual-charger.ts';

/**
 * Driver behaviours: each is ONE real-world driver intent with a known, expected outcome.
 * Property tests generate random sequences of them and assert that the platform counts exactly
 * the expected attempts — the "no double counting" proof — and classifies each one correctly.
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
] as const;
export type Behavior = (typeof BEHAVIORS)[number];

export type ExpectedAttempt = {
  readonly status: 'Succeeded' | 'Failed';
  readonly reason: string | null;
  readonly first: boolean;
};

export const EXPECTED: Readonly<Record<Behavior, readonly ExpectedAttempt[]>> = {
  success: [{ status: 'Succeeded', reason: null, first: true }],
  tapFirstSuccess: [{ status: 'Succeeded', reason: null, first: true }],
  authRejected: [{ status: 'Failed', reason: 'AuthorizationRejected', first: true }],
  tapRejectedThenPlug: [{ status: 'Failed', reason: 'AuthorizationRejected', first: true }],
  authTimeout: [{ status: 'Failed', reason: 'AuthorizationTimeout', first: true }],
  plugAndLeave: [{ status: 'Failed', reason: 'NoTransaction', first: true }],
  connectorFault: [{ status: 'Failed', reason: 'ConnectorFaulted', first: true }],
  earlyStop: [{ status: 'Failed', reason: 'StoppedBeforeThreshold', first: true }],
  noEnergy: [{ status: 'Failed', reason: 'NoEnergyDelivered', first: true }],
  retryAfterRejection: [
    { status: 'Failed', reason: 'AuthorizationRejected', first: true },
    { status: 'Succeeded', reason: null, first: false },
  ],
};

const MIN = 60_000;

/** State a behaviour needs across calls: the connector's cumulative meter register. */
export type BehaviorContext = { meterWh: number; n: number };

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

const finish = async (c: VirtualCharger, evse: number, ctx: BehaviorContext, reason = 'EVDisconnected') => {
  await c.stopTransaction(evse, ctx.meterWh, reason);
  await c.status(evse, 'Finishing');
  c.advance(30_000);
  await c.status(evse, 'Available');
};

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
    case 'plugAndLeave':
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
    case 'earlyStop':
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
    case 'noEnergy':
      await c.status(evse, 'Preparing');
      await c.authorize(token);
      await c.startTransaction(evse, token, ctx.meterWh);
      for (let m = 0; m < 3; m++) {
        c.advance(MIN);
        await c.meter(evse, { energyWh: ctx.meterWh, powerW: 0, voltageV: 230 });
      }
      await finish(c, evse, ctx, 'Local');
      return;
    case 'retryAfterRejection':
      await perform(c, evse, 'authRejected', ctx);
      c.advance(MIN);
      await perform(c, evse, 'success', ctx);
      ctx.n -= 1; // one composite behaviour
      return;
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
