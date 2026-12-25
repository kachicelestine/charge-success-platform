import type { Rng } from '@csp/shared-kernel';
import { seededRng } from '@csp/shared-kernel';
import {
  type Behavior,
  type BehaviorContext,
  perform,
  STARTS_TRANSACTION,
  type VirtualCharger,
} from '@csp/testing';
import { SiteBattery } from './site-battery.ts';
import type { ScenarioSpec } from './spec.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SLOT = 30 * 60_000;
/** Drivers arrive between 06:00 and 23:00 UTC, in 30-minute slots (one driver per slot). */
const FIRST_SLOT = 6 * 2;
const LAST_SLOT = 23 * 2;

const pick = (rng: Rng, weights: Readonly<Partial<Record<Behavior, number>>>): Behavior => {
  const entries = Object.entries(weights) as [Behavior, number][];
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let r = rng.next() * total;
  for (const [b, w] of entries) {
    r -= w;
    if (r < 0) return b;
  }
  return entries[entries.length - 1]?.[0] ?? 'success';
};

export type ChargerPlan = {
  readonly chargerId: string;
  readonly version: '1.6' | '2.0.1';
  readonly seed: number;
  /** Runs off an on-site battery (`site-battery.ts`). Simulation truth: the pipeline never sees it. */
  readonly battery: boolean;
};

/**
 * One behaviour as the simulator played it: where, when, and which. The run manifest is a list of
 * these. It carries no fault labels; only the verifier joins it to them (`ground-truth/`).
 */
export type ManifestEntry = {
  readonly chargerId: string;
  readonly version: '1.6' | '2.0.1';
  readonly evseId: number;
  readonly behavior: Behavior;
  /** When the behaviour began and ended, in simulation time (ISO 8601, UTC). */
  readonly from: string;
  readonly to: string;
  /**
   * The token the driver presented to pay with, raw, or null if none. Simulation truth for the
   * simulated payment provider (`payments.ts`); the pipeline only ever sees tokens hashed.
   */
  readonly token: string | null;
  /** Energy the charger's meter advanced during the behaviour, in Wh. */
  readonly energyWh: number;
};

/** Deterministic charger list for a scenario. */
export const planFleet = (spec: ScenarioSpec): ChargerPlan[] => {
  const rng = seededRng(spec.seed);
  // Its own stream, so a scenario without power-limited sites draws exactly the numbers it always did.
  const power = spec.power;
  const powerRng = power ? seededRng(spec.seed ^ 0x5bd1e995) : null;
  return Array.from({ length: spec.chargers }, (_, i) => ({
    chargerId: `SIM-${String(i + 1).padStart(3, '0')}`,
    version: rng.next() < spec.share201 ? '2.0.1' : '1.6',
    seed: rng.int(1, 2 ** 31 - 1),
    battery: powerRng !== null && power !== undefined && powerRng.next() < power.batteryShare,
  }));
};

/**
 * Plays one charger through the whole scenario on a virtual charger (offline or live transport).
 * Every random choice comes from the charger's own seeded RNG.
 */
export const playCharger = async (
  spec: ScenarioSpec,
  plan: ChargerPlan,
  charger: VirtualCharger,
): Promise<{ intents: number; manifest: readonly ManifestEntry[] }> => {
  const rng = seededRng(plan.seed);
  const start = Date.parse(spec.start);
  const evses = Array.from({ length: spec.evsesPerCharger }, (_, i) => i + 1);
  const ctx = new Map<number, BehaviorContext>(
    evses.map((e) => [e, { meterWh: rng.int(100_000, 900_000), n: 0 }]),
  );
  let intents = 0;
  const manifest: ManifestEntry[] = [];

  const moveTo = async (t: number) => {
    // Clock-aligned readings every hour keep event time moving while nobody charges.
    while (charger.clock.now() + HOUR <= t) {
      charger.advance(HOUR);
      for (const e of evses) await charger.clockAligned(e, ctx.get(e)?.meterWh ?? 0);
    }
    if (t > charger.clock.now()) charger.advance(t - charger.clock.now());
  };

  charger.clock.set(start as never);
  // A battery site's charging behaviours draw from its battery; it refills from the grid.
  const battery = plan.battery ? new SiteBattery(() => charger.clock.now()) : null;
  if (battery) for (const c of ctx.values()) c.supply = battery;
  // Power decisions (queues) use their own stream, so other scenarios' draws don't move.
  const power = spec.power;
  const powerRng = power ? seededRng(plan.seed ^ 0x2545f491) : null;

  /** One driver. A battery site with nothing left turns away anyone who came to charge. */
  const drive = async (evse: number, planned: Behavior) => {
    const behavior: Behavior =
      battery && STARTS_TRANSACTION.has(planned) && !battery.accepting() ? 'siteDepleted' : planned;
    intents += behavior === 'retryAfterRejection' ? 2 : 1;
    const from = charger.nowIso();
    const c = ctx.get(evse) ?? { meterWh: 0, n: 0 };
    const before = c.meterWh;
    const token = await perform(charger, evse, behavior, c);
    manifest.push({
      chargerId: plan.chargerId,
      version: plan.version,
      evseId: evse,
      behavior,
      from,
      to: charger.nowIso(),
      token,
      energyWh: c.meterWh - before,
    });
  };

  await charger.connect();
  await charger.boot();
  for (const e of evses) await charger.status(e, 'Available');

  for (let day = 0; day < spec.days; day++) {
    const dayStart = start + day * DAY;
    // A reported outage: the station says it is faulted for a few hours (no drivers then).
    let outage: { from: number; to: number } | null = null;
    if (day % 7 === 0 && rng.next() < spec.outage.weeklyProbability) {
      const from = dayStart + rng.int(FIRST_SLOT, LAST_SLOT - 8) * SLOT;
      outage = { from, to: from + rng.int(spec.outage.hours[0], spec.outage.hours[1]) * HOUR };
    }
    const drivers = rng.int(spec.driversPerDay[0], spec.driversPerDay[1]);
    const slots = new Set<number>();
    while (slots.size < drivers) slots.add(rng.int(FIRST_SLOT, LAST_SLOT - 1));
    const events: { at: number; outage?: true; run: () => Promise<void> }[] = [...slots].map((slot) => {
      const evse = evses[rng.int(0, evses.length - 1)] ?? 1;
      const behavior = pick(rng, spec.behaviors);
      return { at: dayStart + slot * SLOT + rng.int(0, 10) * 60_000, run: () => drive(evse, behavior) };
    });
    /** Whether a driver arriving now finds the station in its outage. */
    const inOutage = () =>
      outage !== null && charger.clock.now() >= outage.from && charger.clock.now() < outage.to;
    // A queue: drivers back to back, one to two minutes apart, taking the EVSEs in turn.
    if (power && powerRng && powerRng.next() < power.queueDailyProbability) {
      const at = dayStart + powerRng.int(FIRST_SLOT, LAST_SLOT - 4) * SLOT + powerRng.int(0, 10) * MIN;
      const size = powerRng.int(power.queueDrivers[0], power.queueDrivers[1]);
      const gaps = Array.from({ length: size }, () => powerRng.int(1, 2) * MIN);
      events.push({
        at,
        run: async () => {
          for (let q = 0; q < size; q++) {
            if (q > 0) charger.advance(gaps[q] ?? MIN);
            if (inOutage()) break; // the rest of the queue finds the station faulted and leaves
            await drive(evses[q % evses.length] ?? 1, 'success');
          }
        },
      });
    }
    if (outage) {
      const o = outage;
      events.push({
        at: o.from,
        outage: true,
        // A queued driver still charging when the outage was due holds it back until that session
        // ends (moveTo never goes back). It still ends on time.
        run: async () => {
          await charger.status(0, 'Faulted', { errorCode: 'PowerSwitchFailure' });
          await moveTo(o.to);
          await charger.status(0, 'Available');
        },
      });
    }
    events.sort((a, b) => a.at - b.at);
    for (const ev of events) {
      if (outage && ev.at > outage.from && ev.at < outage.to) continue; // drivers see a faulted station
      // A driver who arrived while a queue was being served left; an outage is never skipped.
      if (power && !ev.outage && ev.at < charger.clock.now()) continue;
      await moveTo(ev.at);
      await ev.run();
    }
  }
  await moveTo(start + spec.days * DAY);
  return { intents, manifest };
};
