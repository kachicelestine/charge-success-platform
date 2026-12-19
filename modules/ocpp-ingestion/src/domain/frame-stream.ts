import { type ChargerId, fnv1a64, type Instant } from '@csp/shared-kernel';
import type { ChargerEvent, InboundRecord, OcppVersion, RpcFrame } from './model.ts';
import { translateV16 } from './translate-v16.ts';
import { translateV201 } from './translate-v201.ts';
import {
  clockNow,
  emit,
  eventTime,
  type HeldDraft,
  type IngestionDeps,
  type IngestionEvent,
  learnSkew,
  NO_CONTEXT,
  type PendingCall,
  remember,
  type TxContext,
  type Work,
} from './work.ts';

/**
 * FrameStream: one aggregate per charger. It owns every invariant of turning a
 * raw, at-least-once, possibly duplicated and reordered frame mirror into a clean event stream:
 *
 *  1. A mirrored record is applied at most once (per-connection high-water mark on gateway `seq`).
 *  2. A retransmitted OCPP message — same (direction, type, messageId) and same payload — is
 *     accepted once. A reused messageId with a different payload is a new message.
 *  3. A 2.0.1 `seqNo` gap is reported exactly once per gap.
 *  4. Offline-queued messages keep their charger timestamp and are tagged, never reordered.
 *  5. Emitted events get a gap-free, monotonic `seq` per charger, so every downstream context can
 *     deduplicate with a single high-water mark.
 *  6. One timeline per charger: every event is dated on the charger's clock. The receive clock
 *     only maps timestamp-less messages onto it, so shifting every receive time by a constant
 *     changes no event (property-tested). Events that arrive before the clock is known are held.
 *  7. Every CALL is tracked until its response, so an unanswered call is reported once and a
 *     response is "uncorrelated" only when its call was never mirrored.
 *
 * The state is plain JSON (bounded in size) so it can be snapshotted per batch.
 */
export type FrameStream = {
  readonly chargerId: ChargerId;
  /** Optimistic-concurrency version, incremented by the repository on every save. */
  readonly version: number;
  readonly protocol: OcppVersion | null;
  readonly connections: readonly { readonly id: string; readonly lastSeq: number }[];
  readonly recentKeys: readonly { readonly key: string; readonly hash: string }[];
  readonly pending: readonly PendingCall[];
  readonly transactions: readonly TxContext[];
  /** receivedAt − charger timestamp, from the last live (non-offline) timestamped message. */
  readonly skewMs: number | null;
  /** Events waiting for the charger's first timestamp (invariant 6); empty once the skew is known. */
  readonly held: readonly HeldDraft[];
  /** Last assigned charger-event sequence number. */
  readonly eventSeq: number;
};

export const emptyFrameStream = (chargerId: ChargerId): FrameStream => ({
  chargerId,
  version: 0,
  protocol: null,
  connections: [],
  recentKeys: [],
  pending: [],
  transactions: [],
  skewMs: null,
  held: [],
  eventSeq: 0,
});

/** 1.6-only and 2.x-only actions identify the protocol when the ConnectionOpened record was lost. */
const inferVersion = (frame: RpcFrame): OcppVersion | null => {
  if (frame.type !== 'CALL' && frame.type !== 'SEND') return null;
  if (['StartTransaction', 'StopTransaction', 'RemoteStartTransaction'].includes(frame.action)) return '1.6';
  if (['TransactionEvent', 'NotifyEvent', 'RequestStartTransaction'].includes(frame.action)) return '2.0.1';
  return null;
};

const frameHash = (frame: RpcFrame): string => fnv1a64(JSON.stringify(frame));

/**
 * Reports calls unanswered for longer than the time-out, measured on the charger's clock. Each
 * time-out is placed before any event of this record that happened after it, so downstream
 * contexts see facts in event-time order (a timed-out Authorize precedes the unplug that ended it).
 */
const expirePending = (w: Work, now: Instant): void => {
  const timeout = w.deps.policy.callTimeoutMs;
  const due = w.pending.filter((c) => c.sentAt < now - timeout).sort((a, b) => a.sentAt - b.sentAt);
  for (const p of due) {
    w.pending = w.pending.filter((c) => c.key !== p.key);
    const occurredAt = (p.sentAt + timeout) as Instant;
    emit(
      w,
      { type: 'OcppCallTimedOut', data: { action: p.action, direction: p.direction }, occurredAt },
      p.messageId,
      p.action,
    );
    const timedOut = w.drafts.pop();
    if (!timedOut) continue;
    const at = w.drafts.findIndex((d) => d.draft.occurredAt > occurredAt);
    w.drafts.splice(at === -1 ? w.drafts.length : at, 0, timedOut);
  }
};

/** Past these bounds the charger's clock is assumed to match the receive clock (skew 0). */
const mustRelease = (w: Work, record: InboundRecord): boolean => {
  const oldest = w.held[0];
  return (
    record.kind === 'ConnectionClosed' ||
    w.held.length + w.drafts.length >= w.deps.policy.maxHeld ||
    (oldest !== undefined && record.receivedAt - oldest.receivedAt >= w.deps.policy.clockWaitMs)
  );
};

// ── the aggregate's single command ─────────────────────────────────────────────

export type AcceptResult = { readonly stream: FrameStream; readonly events: readonly IngestionEvent[] };

export const acceptRecord = (
  stream: FrameStream,
  record: InboundRecord,
  deps: IngestionDeps,
): AcceptResult => {
  const policy = deps.policy;

  // Invariant 1: at most once per mirrored record.
  const conn = stream.connections.find((c) => c.id === record.connectionId);
  const lastSeq = conn ? conn.lastSeq : -1;
  if (record.seq <= lastSeq) {
    return {
      stream,
      events: [{ type: 'ReplayDropped', connectionId: record.connectionId, seq: record.seq }],
    };
  }

  const w: Work = {
    chargerId: stream.chargerId,
    deps,
    record,
    protocol: stream.protocol,
    pending: [...stream.pending],
    transactions: [...stream.transactions],
    skewMs: stream.skewMs,
    held: [...stream.held],
    drafts: [],
    notes: [],
  };
  let recentKeys = stream.recentKeys;

  // A hole in the gateway's sequence that no MirrorGap record explained.
  if (record.seq > lastSeq + 1 && record.kind !== 'MirrorGap') {
    emit(
      w,
      {
        type: 'MirrorGapDetected',
        data: { connectionId: record.connectionId, fromSeq: lastSeq + 1, toSeq: record.seq - 1 },
        occurredAt: eventTime(w, null),
      },
      null,
      null,
    );
  }
  const connections = [
    ...stream.connections.filter((c) => c.id !== record.connectionId),
    { id: record.connectionId, lastSeq: record.seq },
  ].slice(-policy.maxConnections);

  // Time-outs that fell due before this record are emitted first, so downstream contexts see
  // facts in event-time order (a timed-out Authorize precedes the unplug that followed it).
  expirePending(w, clockNow(w));

  switch (record.kind) {
    case 'ConnectionOpened':
      w.protocol = record.protocol ?? w.protocol;
      emit(
        w,
        { type: 'ChargerConnected', data: { protocol: record.subprotocol }, occurredAt: eventTime(w, null) },
        null,
        null,
      );
      break;
    case 'ConnectionClosed':
      // Responses to in-flight calls can no longer arrive on this connection.
      w.pending = [];
      emit(
        w,
        {
          type: 'ChargerDisconnected',
          data: { code: record.code, reason: record.reason },
          occurredAt: eventTime(w, null),
        },
        null,
        null,
      );
      break;
    case 'MirrorGap':
      emit(
        w,
        {
          type: 'MirrorGapDetected',
          data: { connectionId: record.connectionId, fromSeq: record.fromSeq, toSeq: record.toSeq },
          occurredAt: eventTime(w, null),
        },
        null,
        null,
      );
      break;
    case 'Frame': {
      const frame = record.frame;
      if (frame.type === 'Malformed') {
        w.notes.push({
          type: 'FrameRejected',
          connectionId: record.connectionId,
          seq: record.seq,
          reason: frame.reason,
        });
        break;
      }
      // Invariant 2: retransmissions are accepted once.
      const key = `${record.direction}|${frame.type}|${frame.messageId}`;
      const hash = frameHash(frame);
      const seen = recentKeys.find((k) => k.key === key);
      if (seen && seen.hash === hash) {
        w.notes.push({
          type: 'DuplicateFrameDropped',
          messageId: frame.messageId,
          direction: record.direction,
        });
        break;
      }
      if (seen)
        w.notes.push({ type: 'MessageIdReused', messageId: frame.messageId, direction: record.direction });
      recentKeys = [...recentKeys.filter((k) => k.key !== key), { key, hash }].slice(-policy.dedupeWindow);

      const version = w.protocol ?? inferVersion(frame);
      if (version === null) {
        w.notes.push({
          type: 'FrameRejected',
          connectionId: record.connectionId,
          seq: record.seq,
          reason: 'UnknownProtocol',
        });
        break;
      }
      w.protocol = version;
      if (version === '1.6') translateV16(w, record.direction, frame);
      else translateV201(w, record.direction, frame);
      // Invariant 7: calls the translator did not need are still tracked, without context.
      const callKey = `${record.direction}|${frame.messageId}`;
      if (frame.type === 'CALL' && !w.pending.some((p) => p.key === callKey)) {
        remember(w, {
          key: callKey,
          direction: record.direction,
          messageId: frame.messageId,
          action: frame.action,
          at: clockNow(w),
          ctx: NO_CONTEXT,
        });
      }
      break;
    }
  }

  // Time out calls this record's own timestamps show to be overdue.
  expirePending(w, clockNow(w));

  // Invariant 6: hold events until the charger's clock is known, within bounds.
  if (w.skewMs === null && w.held.length + w.drafts.length > 0 && mustRelease(w, record)) learnSkew(w, 0);
  const ready: HeldDraft[] = [
    ...w.held,
    ...w.drafts.map((d) => ({
      ...d,
      receivedAt: record.receivedAt,
      connectionId: record.connectionId,
      frameSeq: record.seq,
    })),
  ];
  const clockKnown = w.skewMs !== null;
  const held = clockKnown ? [] : ready;

  // Invariant 5: identity and gap-free sequence.
  const ocppVersion = w.protocol ?? '1.6';
  let eventSeq = stream.eventSeq;
  const normalised: IngestionEvent[] = (clockKnown ? ready : []).map((d) => {
    eventSeq += 1;
    const event = {
      ...d.draft,
      id: `${stream.chargerId}:${eventSeq}`,
      chargerId: stream.chargerId,
      seq: eventSeq,
      receivedAt: d.receivedAt,
      ocppVersion,
      offline: d.draft.offline ?? false,
      source: {
        connectionId: d.connectionId,
        frameSeq: d.frameSeq,
        messageId: d.messageId,
        action: d.action,
      },
    } as ChargerEvent;
    return { type: 'ChargerEventNormalised', event };
  });

  return {
    stream: {
      chargerId: stream.chargerId,
      version: stream.version,
      protocol: w.protocol,
      connections,
      recentKeys,
      pending: w.pending,
      transactions: w.transactions,
      skewMs: w.skewMs,
      held,
      eventSeq,
    },
    events: [...w.notes, ...normalised],
  };
};
