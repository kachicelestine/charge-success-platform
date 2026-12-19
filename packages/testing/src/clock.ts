import type { Clock } from '@csp/shared-kernel';
import { Duration, type Instant } from '@csp/shared-kernel';

/** A clock tests and simulations move by hand. */
export class ManualClock implements Clock {
  private t: number;
  constructor(start: Instant | string) {
    this.t = typeof start === 'string' ? Date.parse(start) : start;
  }
  now(): Instant {
    return this.t as Instant;
  }
  advance(d: Duration | number): Instant {
    this.t += typeof d === 'number' ? Duration.ms(d) : d;
    return this.t as Instant;
  }
  set(t: Instant): void {
    this.t = t;
  }
}
