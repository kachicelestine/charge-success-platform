import type { Behavior, SimVersion } from '@csp/testing';

/**
 * Ground truth for the simulator's faults: who really failed, for every behaviour that fails an
 * attempt. Spec: `docs/specs/ground-truth.md`.
 *
 * Nothing that infers or attributes may read this file. A dependency-cruiser rule
 * (`no-peeking-at-ground-truth`) lets only the verifier, its CLI and its tests import it, so the
 * pipeline is graded against labels it can't see (design doc 0002 §4.4).
 */
export type FaultDomain = 'Vehicle' | 'Charger' | 'Power' | 'Service';
/** What a correct attribution answers: the true domain if the evidence decides it, else Unknown. */
export type ExpectedAnswer = FaultDomain | 'Unknown';

export type Label = {
  readonly domain: FaultDomain;
  /** The true cause, in plain words. */
  readonly cause: string;
  /**
   * The ChargeX MREC code for the true cause, where one applies. Checked with the MREC mapping spec
   * (`docs/specs/mrec-mapping.md`), which lists the codes still unverified against INL's table.
   */
  readonly mrec: string | null;
};

/** Behaviours whose attempts all succeed; they have no fault to label. */
export type SucceedingBehavior = 'success' | 'tapFirstSuccess';
export type FailingBehavior = Exclude<Behavior, SucceedingBehavior>;

/** One label per failing behaviour. For `retryAfterRejection` it labels the first (failed) attempt. */
export const LABELS: Readonly<Record<FailingBehavior, Label>> = {
  authRejected: { domain: 'Service', cause: 'The authorization service refused the card.', mrec: null },
  tapRejectedThenPlug: {
    domain: 'Service',
    cause: 'The authorization service refused the card tapped before plugging in.',
    mrec: null,
  },
  // Not CX009: MREC's AuthorizationTimeout is a driver who doesn't authorize in time (mapping spec §2.1).
  authTimeout: { domain: 'Service', cause: 'The authorization service never answered.', mrec: null },
  retryAfterRejection: {
    domain: 'Service',
    cause: 'The authorization service refused the first card; the driver retried and charged.',
    mrec: null,
  },
  plugAndLeave: {
    domain: 'Vehicle',
    cause: 'The car never started its charging handshake, so the driver left.',
    mrec: null,
  },
  chargerScreenFrozen: {
    domain: 'Charger',
    cause: "The charger's screen froze, so the driver left.",
    mrec: null,
  },
  connectorFault: { domain: 'Charger', cause: 'The connector lock failed.', mrec: 'CX001' },
  earlyStop: { domain: 'Vehicle', cause: 'The car dropped the charging link a minute in.', mrec: null },
  chargerCommLost: {
    domain: 'Charger',
    cause: "The charger's power-line modem dropped the link a minute in.",
    mrec: null,
  },
  noEnergy: { domain: 'Vehicle', cause: 'The car drew no energy.', mrec: null },
  powerModuleFailure: {
    domain: 'Charger',
    cause: 'A power module failed: the charger offered its rating and delivered nothing.',
    mrec: null,
  },
  evRefusal: { domain: 'Vehicle', cause: "The car's battery management stopped charging.", mrec: null },
  powerLoss: { domain: 'Power', cause: "The site's supply was cut mid-session.", mrec: 'CX015' },
  firmwareCrash: {
    domain: 'Charger',
    cause: 'The firmware crashed and a watchdog restarted the station.',
    mrec: null,
  },
  undervoltage: {
    domain: 'Power',
    cause: "The supply voltage sagged below the charger's limit.",
    mrec: 'CX006',
  },
  overheat: { domain: 'Charger', cause: 'The charger overheated.', mrec: 'CX003' },
  // Decided by the sessions before it, not by its own frames (power-signals spec §3).
  siteDepleted: {
    domain: 'Power',
    cause: "Back-to-back sessions drained the site's battery, so the charger had nothing to offer.",
    mrec: null,
  },
};

/**
 * Evidence twins: behaviours that put identical frames on the wire in the listed versions
 * (card tokens aside, which the pipeline only ever sees hashed). No rule can tell twins apart,
 * so when their domains differ the only correct answer is Unknown. Tests prove each group is
 * identical, and that no other pair with different domains is.
 */
export const TWINS: readonly {
  readonly behaviors: readonly FailingBehavior[];
  readonly versions: readonly SimVersion[];
}[] = [
  { behaviors: ['plugAndLeave', 'chargerScreenFrozen'], versions: ['1.6', '2.0.1'] },
  { behaviors: ['earlyStop', 'chargerCommLost'], versions: ['1.6', '2.0.1'] },
  { behaviors: ['noEnergy', 'powerModuleFailure'], versions: ['1.6'] },
];

export const isFailing = (b: Behavior): b is FailingBehavior => b in LABELS;

/** The answer a correct attribution gives for this behaviour's failed attempt in this version. */
export const expectedAnswer = (b: FailingBehavior, version: SimVersion): ExpectedAnswer => {
  const domain = LABELS[b].domain;
  const twin = TWINS.find((t) => t.versions.includes(version) && t.behaviors.includes(b));
  if (twin?.behaviors.some((other) => LABELS[other].domain !== domain)) return 'Unknown';
  return domain;
};
