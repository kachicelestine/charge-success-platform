import type { Instant } from '@csp/shared-kernel';
import { byCode, type KnownAttempt, type KnownSession } from './facts.ts';
import { anchorOf, type Hold, placement } from './hold.ts';
import type { PaymentPolicy } from './policy.ts';

export type MatchedBy = 'token' | 'evse-time';
export type Match = {
  readonly attempt: KnownAttempt;
  readonly by: MatchedBy;
  readonly session: KnownSession | null;
};

/** The session an attempt delivered energy in, if `sessions.v1` has reported it. */
export const sessionOf = (a: KnownAttempt, sessions: readonly KnownSession[]): KnownSession | null =>
  sessions.find(
    (s) => (a.sessionId !== null && s.sessionId === a.sessionId) || s.attemptIds.includes(a.attemptId),
  ) ?? null;

/**
 * When the driver stopped charging: the session's end, or with no session the attempt's decision.
 * Null while the attempt is open or its session is still running: nothing to settle yet.
 */
export const endOf = (a: KnownAttempt, session: KnownSession | null): Instant | null => {
  if (session !== null) return session.endedAt;
  if (a.sessionId !== null) return null; // a session we haven't heard of yet: still running, as far as we know
  return a.decidedAt;
};

const nearest = (anchor: Instant) => (x: KnownAttempt, y: KnownAttempt) =>
  Math.abs(x.startedAt - anchor) - Math.abs(y.startedAt - anchor) || byCode(x.attemptId, y.attemptId);

/**
 * The attempt a hold belongs to (spec §5): by token, else by EVSE and time, else none. A pure
 * function of the hold and the attempts and sessions held, recomputed whenever they change.
 */
export const matchHold = (
  h: Hold,
  attempts: readonly KnownAttempt[],
  sessions: readonly KnownSession[],
  p: PaymentPolicy,
): Match | null => {
  const placed = placement(h);
  const anchor = anchorOf(h);
  const token = placed?.tokenHash ?? null;
  if (token !== null) {
    const byToken = attempts
      .filter((a) => a.tokenHash === token && Math.abs(a.startedAt - anchor) <= p.matchWindowMs)
      .sort(nearest(anchor))[0];
    if (byToken) return { attempt: byToken, by: 'token', session: sessionOf(byToken, sessions) };
  }
  const evse = placed?.evseId ?? null;
  if (evse !== null) {
    const active = attempts
      .filter((a) => {
        if (a.evseId !== evse || a.startedAt - p.matchWindowMs > anchor) return false;
        const end = endOf(a, sessionOf(a, sessions));
        return end === null || end >= anchor;
      })
      .sort(nearest(anchor))[0];
    if (active) return { attempt: active, by: 'evse-time', session: sessionOf(active, sessions) };
  }
  return null;
};
