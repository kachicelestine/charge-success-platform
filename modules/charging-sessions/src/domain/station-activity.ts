import type { AttemptId, ChargerId, Instant, SessionId } from '@csp/shared-kernel';
import {
  type AttemptTrigger,
  type DecidedAttempt,
  type FailureReason,
  fail,
  meetsSuccessPolicy,
  type OpenAttempt,
  succeed,
  withEvidence,
} from './attempt.ts';
import type { Availability, Observation } from './observation.ts';
import type { ChargingPolicies } from './policies.ts';
import { type ActiveSession, applyRegister, type EndedSession, endSession } from './session.ts';

/**
 * StationActivity — one aggregate per charging station (ADR 0008). Attempts and sessions are
 * entities inside it because their invariants cross: "one attempt per connector intent" needs
 * every connector's state, and an attempt's outcome depends on its session's energy. The
 * station is also the partition key, so a single writer owns it and the boundary costs no
 * contention.
 *
 * Invariants:
 *  - Each charger event is applied at most once (`lastSeq` high-water mark).
 *  - One open attempt per connector; a busy connector never opens another.
 *  - An attempt's outcome is decided only by the SuccessPolicy, once; decided attempts leave
 *    the aggregate and can no longer change.
 *  - `first` is set once, when the attempt opens.
 *  - A session's energy never decreases, and a session ends exactly once.
 */
export type ConnectorActivity = {
  readonly evseId: number;
  readonly connectorId: number;
  readonly availability: Availability | null;
  readonly attempt: OpenAttempt | null;
  readonly session: ActiveSession | null;
  /** A rejected tap was followed by this plug-in: same driver, no new attempt until free again. */
  readonly absorbed: boolean;
};

export type StationActivity = {
  readonly chargerId: ChargerId;
  readonly version: number;
  readonly lastSeq: number;
  readonly watermark: Instant | null;
  readonly attemptCount: number;
  readonly sessionCount: number;
  readonly connectors: readonly ConnectorActivity[];
  /** An attempt whose connector is not known yet: a card tap or app start before the plug-in. */
  readonly unbound: OpenAttempt | null;
  /** When an unbound attempt last failed on the spot (e.g. a rejected tap). */
  readonly lastRejectedAt: Instant | null;
  readonly history: readonly { readonly decidedAt: Instant; readonly failed: boolean }[];
  /** Last assigned output-event number: attempts.v1 / sessions.v1 consumers deduplicate on it. */
  readonly eventCount: number;
};

export type ActivityEvent =
  | { readonly type: 'AttemptStarted'; readonly at: Instant; readonly attempt: OpenAttempt }
  | {
      readonly type: 'AttemptSucceeded' | 'AttemptFailed';
      readonly at: Instant;
      readonly attempt: DecidedAttempt;
    }
  | { readonly type: 'SessionStarted'; readonly at: Instant; readonly session: ActiveSession }
  | { readonly type: 'SessionEnded'; readonly at: Instant; readonly session: EndedSession };

export const emptyStationActivity = (chargerId: ChargerId): StationActivity => ({
  chargerId,
  version: 0,
  lastSeq: 0,
  watermark: null,
  attemptCount: 0,
  sessionCount: 0,
  connectors: [],
  unbound: null,
  lastRejectedAt: null,
  history: [],
  eventCount: 0,
});

// ── working copy ───────────────────────────────────────────────────────────────

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Conn = Mutable<ConnectorActivity>;
type W = {
  s: Mutable<StationActivity>;
  conns: Conn[];
  events: ActivityEvent[];
  p: ChargingPolicies;
  obs: Observation;
};

const at = (w: W): Instant => w.obs.at;

const findConn = (w: W, evseId: number): Conn | undefined => w.conns.find((c) => c.evseId === evseId);

const conn = (w: W, evseId: number, connectorId = 1): Conn => {
  const hit = findConn(w, evseId);
  if (hit) return hit;
  const created: Conn = {
    evseId,
    connectorId,
    availability: null,
    attempt: null,
    session: null,
    absorbed: false,
  };
  w.conns.push(created);
  w.conns.sort((a, b) => a.evseId - b.evseId);
  return created;
};

const connBySession = (w: W, transactionRef: string): Conn | undefined =>
  w.conns.find((c) => c.session?.transactionRef === transactionRef);

const engaged = (c: Conn): boolean => c.attempt !== null || c.session !== null;

const isFirst = (w: W, startedAt: Instant): boolean =>
  !w.s.history.some(
    (h) => h.failed && h.decidedAt <= startedAt && startedAt - h.decidedAt <= w.p.firstAttempt.retryWindowMs,
  );

const newAttempt = (
  w: W,
  where: { evseId: number; connectorId: number },
  trigger: AttemptTrigger,
  tokenHash: string | null,
  authorized: boolean | null,
): OpenAttempt => {
  w.s.attemptCount += 1;
  const attempt: OpenAttempt = {
    status: 'Open',
    id: `${w.s.chargerId}#a${w.s.attemptCount}` as AttemptId,
    evseId: where.evseId,
    connectorId: where.connectorId,
    startedAt: at(w),
    trigger,
    first: isFirst(w, at(w)),
    tokenHash,
    sessionId: null,
    transactionRef: null,
    energyWh: 0,
    evidence: [w.obs.seq],
    authorized,
    chargingSince: null,
    lastChargingAt: null,
  };
  w.events.push({ type: 'AttemptStarted', at: at(w), attempt });
  return attempt;
};

const record = (w: W, decided: DecidedAttempt): void => {
  w.s.history = [...w.s.history, { decidedAt: decided.decidedAt, failed: decided.status === 'Failed' }].slice(
    -w.p.activity.historySize,
  );
  w.events.push({
    type: decided.status === 'Succeeded' ? 'AttemptSucceeded' : 'AttemptFailed',
    at: decided.decidedAt,
    attempt: decided,
  });
};

const failConn = (w: W, c: Conn, reason: FailureReason, when: Instant = at(w)): void => {
  if (!c.attempt) return;
  const decided = fail(
    withEvidence(c.attempt, w.obs.seq, w.p.activity.maxEvidence),
    when,
    reason,
    w.p.success,
  );
  c.attempt = null;
  record(w, decided);
};

const failUnbound = (w: W, reason: FailureReason, when: Instant = at(w)): void => {
  if (!w.s.unbound) return;
  const decided = fail(
    withEvidence(w.s.unbound, w.obs.seq, w.p.activity.maxEvidence),
    when,
    reason,
    w.p.success,
  );
  w.s.unbound = null;
  record(w, decided);
};

const touch = (w: W, a: OpenAttempt): OpenAttempt => withEvidence(a, w.obs.seq, w.p.activity.maxEvidence);

const markCharging = (a: OpenAttempt, when: Instant): OpenAttempt => ({
  ...a,
  chargingSince: a.chargingSince ?? when,
  lastChargingAt: a.lastChargingAt === null || when > a.lastChargingAt ? when : a.lastChargingAt,
});

const checkSuccess = (w: W, c: Conn): void => {
  if (c.attempt && meetsSuccessPolicy(c.attempt, w.p.success)) {
    const decided = succeed(c.attempt, at(w), w.p.success);
    c.attempt = null;
    record(w, decided);
  }
};

/**
 * A plug-in or transaction start on a free connector. It binds to a recent unbound attempt
 * (the driver tapped first), is absorbed by a just-rejected tap (same driver, already counted),
 * or opens a new attempt.
 */
const beginIntent = (
  w: W,
  c: Conn,
  trigger: AttemptTrigger,
  tokenHash: string | null,
): OpenAttempt | null => {
  const window = w.p.activity.bindWindowMs;
  if (trigger === 'PlugIn' && w.s.lastRejectedAt !== null && Math.abs(at(w) - w.s.lastRejectedAt) <= window) {
    c.absorbed = true;
    w.s.lastRejectedAt = null;
    return null;
  }
  if (w.s.unbound && at(w) - w.s.unbound.startedAt <= window) {
    const bound = touch(w, { ...w.s.unbound, evseId: c.evseId, connectorId: c.connectorId });
    w.s.unbound = null;
    c.attempt = bound;
    return bound;
  }
  c.attempt = newAttempt(w, c, trigger, tokenHash, null);
  return c.attempt;
};

/** Ends decision windows, stale binds and silent sessions that closed before `now`. */
const expire = (w: W, now: Instant): void => {
  const { decisionWindowMs } = w.p.success;
  for (const c of w.conns) {
    const a = c.attempt;
    if (a && now - a.startedAt > decisionWindowMs) {
      const reason: FailureReason =
        a.authorized === false
          ? 'AuthorizationRejected'
          : a.transactionRef === null
            ? 'DecisionWindowExpired'
            : a.energyWh === 0
              ? 'NoEnergyDelivered'
              : 'DecisionWindowExpired';
      failConn(w, c, reason, (a.startedAt + decisionWindowMs) as Instant);
    }
    const s = c.session;
    if (s && now - s.lastSeenAt > w.p.activity.sessionTimeoutMs) {
      const ended = endSession(s, (s.lastSeenAt + w.p.activity.sessionTimeoutMs) as Instant, 'Timeout');
      c.session = null;
      w.events.push({ type: 'SessionEnded', at: ended.endedAt, session: ended });
    }
  }
  const u = w.s.unbound;
  if (u && now - u.startedAt > w.p.activity.bindWindowMs) {
    // A tap or app start that never reached a connector.
    failUnbound(w, 'NoTransaction', (u.startedAt + w.p.activity.bindWindowMs) as Instant);
  }
};

// ── the aggregate's single command ─────────────────────────────────────────────

export type NumberedEvent = ActivityEvent & { readonly seq: number };
export type ApplyResult = { readonly state: StationActivity; readonly events: readonly NumberedEvent[] };

export const applyObservation = (
  state: StationActivity,
  obs: Observation,
  p: ChargingPolicies,
): ApplyResult => {
  if (obs.seq <= state.lastSeq) return { state, events: [] };

  const w: W = {
    s: { ...state },
    conns: state.connectors.map((c) => ({ ...c })),
    events: [],
    p,
    obs,
  };
  expire(w, obs.at);
  handle(w, obs);

  w.s.lastSeq = obs.seq;
  w.s.watermark = w.s.watermark === null || obs.at > w.s.watermark ? obs.at : w.s.watermark;
  w.s.connectors = w.conns;
  const events = w.events.map((e, i) => ({ ...e, seq: state.eventCount + i + 1 }));
  w.s.eventCount = state.eventCount + events.length;
  return { state: w.s, events };
};

const handle = (w: W, obs: Observation): void => {
  switch (obs.kind) {
    case 'StatusReported': {
      if (obs.evseId === 0) {
        if (obs.availability === 'Faulted' || obs.availability === 'Unavailable') {
          for (const c of w.conns) failConn(w, c, 'ConnectorFaulted');
        }
        return;
      }
      const c = conn(w, obs.evseId, obs.connectorId);
      const previous = c.availability;
      c.availability = obs.availability;
      if (c.attempt) c.attempt = touch(w, c.attempt);
      switch (obs.availability) {
        case 'Faulted':
        case 'Unavailable':
          failConn(w, c, 'ConnectorFaulted');
          return;
        case 'Occupied':
          if (!engaged(c) && !c.absorbed && previous !== 'Occupied') beginIntent(w, c, 'PlugIn', null);
          if (obs.charging && c.attempt) {
            c.attempt = markCharging(c.attempt, obs.at);
            checkSuccess(w, c);
          }
          return;
        case 'Available':
          c.absorbed = false;
          // Unplugged without a transaction. With a transaction open, wait for its end.
          if (c.attempt && c.attempt.transactionRef === null) {
            failConn(w, c, c.attempt.authorized === false ? 'AuthorizationRejected' : 'NoTransaction');
          }
          return;
        case 'Reserved':
          return;
      }
      return;
    }

    case 'AuthorizationResolved':
    case 'RemoteStartRequested': {
      const trigger: AttemptTrigger = obs.kind === 'AuthorizationResolved' ? 'Authorize' : 'RemoteStart';
      const rejected: FailureReason =
        obs.kind === 'AuthorizationResolved' ? 'AuthorizationRejected' : 'RemoteStartRejected';
      const target =
        (obs.evseId !== null ? findConn(w, obs.evseId) : undefined) ??
        [...w.conns]
          .filter((c) => c.attempt !== null && c.attempt.authorized === null)
          .sort((a, b) => (b.attempt?.startedAt ?? 0) - (a.attempt?.startedAt ?? 0))[0];

      if (target?.attempt) {
        const a = target.attempt;
        target.attempt = touch(w, {
          ...a,
          tokenHash: a.tokenHash ?? obs.tokenHash,
          authorized: a.authorized === false ? false : obs.accepted,
        });
        if (!obs.accepted) failConn(w, target, rejected);
        return;
      }
      if (target?.session) return; // authorization of a session already under way

      if (w.s.unbound) {
        w.s.unbound = touch(w, { ...w.s.unbound, authorized: obs.accepted });
        if (!obs.accepted) {
          failUnbound(w, rejected);
          w.s.lastRejectedAt = obs.at;
        }
        return;
      }
      if (obs.evseId !== null) {
        const c = conn(w, obs.evseId);
        if (engaged(c)) return;
        c.attempt = newAttempt(w, c, trigger, obs.tokenHash, obs.accepted);
        if (!obs.accepted) {
          failConn(w, c, rejected);
          w.s.lastRejectedAt = obs.at;
        }
        return;
      }
      w.s.unbound = newAttempt(w, { evseId: 0, connectorId: 0 }, trigger, obs.tokenHash, obs.accepted);
      if (!obs.accepted) {
        failUnbound(w, rejected);
        w.s.lastRejectedAt = obs.at;
      }
      return;
    }

    case 'AuthorizationUnanswered': {
      const reason: FailureReason = obs.failed ? 'AuthorizationError' : 'AuthorizationTimeout';
      const target = [...w.conns]
        .filter((c) => c.attempt !== null && c.attempt.authorized === null)
        .sort((a, b) => (b.attempt?.startedAt ?? 0) - (a.attempt?.startedAt ?? 0))[0];
      if (target) {
        failConn(w, target, reason);
        return;
      }
      if (w.s.unbound && w.s.unbound.authorized === null) {
        failUnbound(w, reason);
        w.s.lastRejectedAt = obs.at;
        return;
      }
      // The attempt was already decided around this time (e.g. the driver unplugged first).
      if (w.s.history.some((h) => Math.abs(h.decidedAt - obs.at) <= w.p.activity.bindWindowMs)) return;
      w.s.unbound = newAttempt(w, { evseId: 0, connectorId: 0 }, 'Authorize', null, null);
      failUnbound(w, reason);
      w.s.lastRejectedAt = obs.at;
      return;
    }

    case 'TransactionStarted': {
      const c = conn(w, obs.evseId, obs.connectorId);
      if (c.session?.transactionRef === obs.transactionRef) return;
      if (c.session) {
        const ended = endSession(c.session, obs.at, 'Superseded');
        c.session = null;
        w.events.push({ type: 'SessionEnded', at: obs.at, session: ended });
      }
      let attempt = c.attempt;
      if (!attempt) {
        c.absorbed = false;
        attempt = beginIntent(w, c, 'TransactionStart', obs.tokenHash);
      }
      w.s.sessionCount += 1;
      const session: ActiveSession = {
        status: 'Active',
        id: `${w.s.chargerId}#s${w.s.sessionCount}` as SessionId,
        evseId: c.evseId,
        connectorId: c.connectorId,
        transactionRef: obs.transactionRef,
        attemptIds: attempt ? [attempt.id] : [],
        startedAt: obs.at,
        lastSeenAt: obs.at,
        baselineWh: obs.meterStartWh,
        energyWh: 0,
      };
      c.session = session;
      w.events.push({ type: 'SessionStarted', at: obs.at, session });
      if (c.attempt) {
        c.attempt = touch(w, {
          ...c.attempt,
          sessionId: session.id,
          transactionRef: obs.transactionRef,
          tokenHash: c.attempt.tokenHash ?? obs.tokenHash,
        });
      }
      return;
    }

    case 'MeterSampled': {
      const c = obs.transactionRef !== null ? connBySession(w, obs.transactionRef) : findConn(w, obs.evseId);
      if (!c?.session) return; // idle, clock-aligned reading: it only moves time forward
      const before = c.session.energyWh;
      c.session =
        obs.energyWh === null
          ? { ...c.session, lastSeenAt: obs.at }
          : applyRegister(c.session, obs.energyWh, obs.at);
      if (c.attempt && c.attempt.sessionId === c.session.id) {
        const delivering = c.session.energyWh > before || (obs.powerW ?? 0) > 0;
        let a = touch(w, { ...c.attempt, energyWh: c.session.energyWh });
        if (delivering) a = markCharging(a, obs.at);
        c.attempt = a;
        checkSuccess(w, c);
      }
      return;
    }

    case 'ChargingStateChanged': {
      const c = connBySession(w, obs.transactionRef);
      if (c?.attempt && obs.charging) {
        c.attempt = markCharging(touch(w, c.attempt), obs.at);
        checkSuccess(w, c);
      }
      return;
    }

    case 'TransactionEnded': {
      const c = connBySession(w, obs.transactionRef);
      if (!c?.session) return; // a transaction that started before our history
      const before = c.session.energyWh;
      let session = obs.meterStopWh === null ? c.session : applyRegister(c.session, obs.meterStopWh, obs.at);
      session = { ...session, lastSeenAt: obs.at };
      if (c.attempt && c.attempt.sessionId === session.id) {
        let a = touch(w, { ...c.attempt, energyWh: session.energyWh });
        if (session.energyWh > before && a.chargingSince !== null) a = markCharging(a, obs.at);
        c.attempt = a;
        if (meetsSuccessPolicy(a, w.p.success)) checkSuccess(w, c);
        else failConn(w, c, a.energyWh === 0 ? 'NoEnergyDelivered' : 'StoppedBeforeThreshold');
      }
      const ended = endSession(session, obs.at, obs.stopReason ?? 'Local');
      c.session = null;
      w.events.push({ type: 'SessionEnded', at: obs.at, session: ended });
      return;
    }

    case 'StationRebooted': {
      for (const c of w.conns) {
        failConn(w, c, 'StationRebooted');
        if (c.session) {
          const ended = endSession(c.session, obs.at, 'StationRebooted');
          c.session = null;
          w.events.push({ type: 'SessionEnded', at: obs.at, session: ended });
        }
      }
      failUnbound(w, 'StationRebooted');
      return;
    }

    case 'TimeAdvanced':
      return;
  }
};
