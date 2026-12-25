import { type ChargerId, Instant } from '@csp/shared-kernel';
import type {
  ChargerEvent,
  ChargingState,
  Direction,
  EventDraft,
  InboundRecord,
  OcppVersion,
  RemoteCommand,
  VehicleSignature,
} from './model.ts';

/** Working state and helpers shared by the FrameStream aggregate and its version translators. */
export type PendingContext = {
  readonly tokenHash: string | null;
  readonly evseId: number | null;
  readonly connectorId: number | null;
  readonly meterStartWh: number | null;
  readonly transactionRef: string | null;
  readonly command: RemoteCommand | null;
  /** The token's vehicle signature, when it was a vehicle ID. Absent in contexts saved before ADR 0013. */
  readonly vehicle: VehicleSignature | null;
};
export const NO_CONTEXT: PendingContext = {
  tokenHash: null,
  evseId: null,
  connectorId: null,
  meterStartWh: null,
  transactionRef: null,
  command: null,
  vehicle: null,
};

/** The `vehicle` field of an AuthorizationResolved: present only for a vehicle ID. */
export const vehicleField = (ctx: PendingContext): { vehicle?: VehicleSignature } =>
  ctx.vehicle ? { vehicle: ctx.vehicle } : {};

export type PendingCall = {
  readonly key: string;
  readonly direction: Direction;
  readonly messageId: string;
  readonly action: string;
  /** Event time of the CALL. Results are dated to their request. */
  readonly at: Instant;
  /**
   * Charger-clock time the CALL was sent: drives the time-out. Differs from `at` for an
   * offline-queued message, whose event time is in the past but which was sent just now.
   */
  readonly sentAt: Instant;
  /** Recorded before the charger's clock was known: `sentAt` (and `at`, unless offline) are guesses. */
  readonly clockUnknown: boolean;
  readonly offline: boolean;
  readonly ctx: PendingContext;
};

/**
 * A normalised event waiting for the charger's clock. Events are dated on one timeline, the
 * charger's; until its first live timestamp the skew is unknown, so events that would be dated
 * by guesswork are held (bounded) and dated once it is known.
 */
export type HeldDraft = {
  readonly draft: EventDraft;
  /** Dated by the receive clock (a guess), so it moves when the skew is learned. */
  readonly estimated: boolean;
  readonly messageId: string | null;
  readonly action: string | null;
  readonly receivedAt: Instant;
  readonly connectionId: string;
  readonly frameSeq: number;
};

export type TxContext = {
  readonly ocppTxId: string;
  readonly ref: string;
  readonly evseId: number;
  readonly connectorId: number;
  readonly lastSeqNo: number | null;
  readonly chargingState: ChargingState | null;
  readonly tokenHash: string | null;
};

export type IngestionPolicy = {
  /** A CALL without a response after this much charger-clock time is reported as timed out. */
  readonly callTimeoutMs: number;
  /**
   * How long (receive clock) and how many events to hold while waiting for a charger's first
   * timestamp. Past either bound, or on disconnect, the charger clock is assumed to match ours.
   */
  readonly clockWaitMs: number;
  readonly maxHeld: number;
  readonly dedupeWindow: number;
  readonly maxPending: number;
  readonly maxTransactions: number;
  readonly maxConnections: number;
};
export const DEFAULT_INGESTION_POLICY: IngestionPolicy = {
  callTimeoutMs: 60_000,
  clockWaitMs: 10_000,
  maxHeld: 32,
  dedupeWindow: 512,
  maxPending: 256,
  maxTransactions: 64,
  maxConnections: 8,
};

/** Domain events of this context. Only `ChargerEventNormalised` crosses the boundary. */
export type IngestionEvent =
  | { readonly type: 'ChargerEventNormalised'; readonly event: ChargerEvent }
  | { readonly type: 'ReplayDropped'; readonly connectionId: string; readonly seq: number }
  | { readonly type: 'DuplicateFrameDropped'; readonly messageId: string; readonly direction: Direction }
  | { readonly type: 'MessageIdReused'; readonly messageId: string; readonly direction: Direction }
  | {
      readonly type: 'FrameRejected';
      readonly connectionId: string;
      readonly seq: number;
      readonly reason: string;
    }
  | { readonly type: 'UncorrelatedResponse'; readonly messageId: string; readonly direction: Direction };

export type IngestionDeps = {
  /** Port: hashes ID tokens before they leave the edge (HMAC in production). */
  readonly hashToken: (raw: string) => string;
  readonly policy: IngestionPolicy;
};

/** Mutable working copy used inside one `acceptRecord` call; never escapes it. */
export type Work = {
  readonly chargerId: ChargerId;
  readonly deps: IngestionDeps;
  readonly record: InboundRecord;
  protocol: OcppVersion | null;
  pending: PendingCall[];
  transactions: TxContext[];
  skewMs: number | null;
  held: HeldDraft[];
  drafts: { draft: EventDraft; messageId: string | null; action: string | null; estimated: boolean }[];
  notes: IngestionEvent[];
};

// ── helpers shared by the translators ──────────────────────────────────────────

/**
 * Event time, on the charger's clock. A valid charger timestamp wins (and, for live messages,
 * updates the clock skew). Messages without a timestamp are dated `receivedAt − skew`, which
 * corrects chargers whose clocks are wrong — common in the field — and keeps accelerated
 * simulations consistent. Before the first live timestamp the skew is unknown and the result is
 * a guess (skew 0), which `learnSkew` corrects.
 */
export const eventTime = (w: Work, timestamp: string | null, offline = false): Instant => {
  const received = w.record.receivedAt;
  if (timestamp !== null) {
    const parsed = Instant.parse(timestamp);
    if (parsed.ok) {
      if (!offline) learnSkew(w, received - parsed.value);
      return parsed.value;
    }
  }
  return clockNow(w);
};

/** The charger-clock estimate of "now": what time-outs are measured against. */
export const clockNow = (w: Work): Instant => Math.max(0, w.record.receivedAt - (w.skewMs ?? 0)) as Instant;

/**
 * Sets the skew. The first time it becomes known, every time guessed before it (held events,
 * pending calls, this record's earlier events) is moved onto the charger's clock, so one charger
 * never mixes two timelines.
 */
export const learnSkew = (w: Work, skewMs: number): void => {
  if (w.skewMs === null) {
    const shift = (t: Instant) => Math.max(0, t - skewMs) as Instant;
    const redate = <D extends { draft: EventDraft; estimated: boolean }>(d: D): D =>
      d.estimated
        ? { ...d, estimated: false, draft: { ...d.draft, occurredAt: shift(d.draft.occurredAt) } }
        : d;
    w.held = w.held.map(redate);
    w.drafts = w.drafts.map(redate);
    w.pending = w.pending.map((p) =>
      p.clockUnknown
        ? { ...p, clockUnknown: false, sentAt: shift(p.sentAt), at: p.offline ? p.at : shift(p.at) }
        : p,
    );
  }
  w.skewMs = skewMs;
};

export const emit = (w: Work, draft: EventDraft, messageId: string | null, action: string | null): void => {
  // While the skew is unknown, anything not carrying an offline charger timestamp was dated by
  // the receive clock (a live timestamp would have set the skew before this point).
  w.drafts.push({ draft, messageId, action, estimated: w.skewMs === null && draft.offline !== true });
};

/** Tracks a CALL until its response. `offline`: its event time is an offline charger timestamp. */
export const remember = (
  w: Work,
  call: Omit<PendingCall, 'sentAt' | 'clockUnknown' | 'offline'>,
  offline = false,
): void => {
  const tracked: PendingCall = { ...call, sentAt: clockNow(w), clockUnknown: w.skewMs === null, offline };
  w.pending = [...w.pending.filter((p) => p.key !== call.key), tracked].slice(-w.deps.policy.maxPending);
};

export const takePending = (w: Work, key: string): PendingCall | null => {
  const hit = w.pending.find((p) => p.key === key) ?? null;
  if (hit) w.pending = w.pending.filter((p) => p.key !== key);
  return hit;
};

export const txRef = (w: Work, ocppTxId: string): string => `${w.chargerId}/${ocppTxId}`;

export const findTx = (w: Work, ocppTxId: string): TxContext | null =>
  w.transactions.find((t) => t.ocppTxId === ocppTxId) ?? null;

export const upsertTx = (w: Work, tx: TxContext): void => {
  w.transactions = [...w.transactions.filter((t) => t.ocppTxId !== tx.ocppTxId), tx].slice(
    -w.deps.policy.maxTransactions,
  );
};

export const dropTx = (w: Work, ocppTxId: string): void => {
  w.transactions = w.transactions.filter((t) => t.ocppTxId !== ocppTxId);
};

export const opposite = (d: Direction): Direction =>
  d === 'ChargerToCsms' ? 'CsmsToCharger' : 'ChargerToCsms';
