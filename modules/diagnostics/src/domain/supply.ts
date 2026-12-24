import type { Instant } from '@csp/shared-kernel';

/**
 * charger-health's verdict on one session's supply (`docs/specs/power-signals.md`), in diagnostics'
 * own words. The inbound adapter maps `signals.v1` into this; nothing from the contract leaks in.
 * A verdict this context doesn't know reads as `Unknown`.
 */
export type SupplyVerdict = 'Full' | 'Limited' | 'Depleting' | 'Exhausted' | 'Unknown';

export type SessionSupply = {
  /** The transaction end it judges: that event's seq on `charger-events.v1`. */
  readonly sourceSeq: number;
  /** The transaction end's charger time: supplies are pruned with the facts of that instant. */
  readonly endedAt: Instant;
  readonly verdict: SupplyVerdict;
  /** The charger-event seqs the verdict rests on, across the sessions it chained. */
  readonly evidence: readonly number[];
};
