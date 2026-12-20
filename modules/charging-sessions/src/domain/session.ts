import type { AttemptId, Instant, SessionId } from '@csp/shared-kernel';

/**
 * Our record of energy delivery. Not an OCPP transaction (glossary): it is linked to the
 * attempts that led to it and its delivered energy never decreases.
 */
export type ActiveSession = {
  readonly status: 'Active';
  readonly id: SessionId;
  readonly evseId: number;
  readonly connectorId: number;
  readonly transactionRef: string;
  readonly attemptIds: readonly AttemptId[];
  readonly startedAt: Instant;
  readonly lastSeenAt: Instant;
  /** Meter register at the start; the first reading stands in if the start value was missing. */
  readonly baselineWh: number | null;
  readonly energyWh: number;
};

export type EndedSession = Omit<ActiveSession, 'status'> & {
  readonly status: 'Ended';
  readonly endedAt: Instant;
  readonly endReason: string;
};

export type Session = ActiveSession | EndedSession;

/** Applies a meter register reading. Monotonic by construction: a lower register never lowers energy. */
export const applyRegister = (s: ActiveSession, registerWh: number, at: Instant): ActiveSession => {
  const baselineWh = s.baselineWh ?? registerWh;
  const energyWh = Math.max(s.energyWh, registerWh - baselineWh, 0);
  return { ...s, baselineWh, energyWh, lastSeenAt: at };
};

export const endSession = (s: ActiveSession, at: Instant, reason: string): EndedSession => ({
  ...s,
  status: 'Ended',
  endedAt: at,
  endReason: reason,
});
