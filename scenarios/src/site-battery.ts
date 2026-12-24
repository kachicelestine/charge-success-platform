import type { Supply } from '@csp/testing';

/**
 * A battery-buffered charger, simulated: a small grid connection fills an on-site battery, and the
 * charger draws from the battery. The numbers are illustrative, not any product's. Spec:
 * `docs/specs/power-signals.md` §7.
 */
export const SITE_BATTERY = {
  /** The charger's rating: what it offers while the battery is well charged. */
  ratedW: 50_000,
  /** The grid connection that refills the battery, all the time. */
  gridW: 6_000,
  capacityWh: 8_000,
  /** At or above this state of charge, the charger offers its rating. */
  fullPowerAbove: 0.75,
  /** What it offers at the floor. Between the two, the offer falls in a straight line. */
  floorW: 10_000,
  /** Below this state of charge the charger accepts no new session... */
  floor: 0.25,
  /** ...until the battery has refilled to this. A session already running keeps the floor's offer. */
  resumeAt: 0.5,
} as const;

const HOUR_MS = 3_600_000;

export class SiteBattery implements Supply {
  private wh: number = SITE_BATTERY.capacityWh;
  private last: number;
  private refusing = false;
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
    this.last = now();
  }

  /** The grid has been refilling the battery since the last look. */
  private sync(): number {
    const t = this.now();
    if (t > this.last) {
      this.wh = Math.min(SITE_BATTERY.capacityWh, this.wh + (SITE_BATTERY.gridW * (t - this.last)) / HOUR_MS);
      this.last = t;
    }
    return this.wh / SITE_BATTERY.capacityWh;
  }

  /** Whether a new session can start now. Below the floor it can't, until the battery reaches `resumeAt`. */
  accepting(): boolean {
    const soc = this.sync();
    if (this.refusing && soc >= SITE_BATTERY.resumeAt) this.refusing = false;
    if (!this.refusing && soc < SITE_BATTERY.floor) this.refusing = true;
    return !this.refusing;
  }

  offeredW(): number {
    const soc = this.sync();
    if (this.refusing) return 0;
    const { ratedW, floorW, floor, fullPowerAbove } = SITE_BATTERY;
    if (soc >= fullPowerAbove) return ratedW;
    return Math.round(floorW + ((ratedW - floorW) * Math.max(0, soc - floor)) / (fullPowerAbove - floor));
  }

  draw(watts: number, ms: number): void {
    this.sync();
    this.wh = Math.max(0, this.wh - (watts * ms) / HOUR_MS);
  }
}
