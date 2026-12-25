import type { AttemptView } from '@csp/charging-sessions';
import type { FailureView } from '@csp/diagnostics';
import type { OcppFrameRecordV1, PaymentEventV1 } from '@csp/event-contracts';
import type { PublishedWebhook } from './live-payments.ts';

/**
 * Verifying a live run against evidence, not against a second simulation.
 *
 * A live run compresses simulated days into seconds, so the gateway's receive clock can't date
 * timestamp-less messages (Authorize, in OCPP 1.6 and 2.0.1) the way the simulation did. Comparing the live
 * stack with the faithful simulation therefore mixes two questions. They are checked apart:
 *
 *  1. Completeness: every record the gateway mirrored reached the evidence store exactly once,
 *     and every CALL each charger sent is among them.
 *  2. Equivalence: replaying that evidence, with the gateway's own receive times, through the
 *     in-memory domain gives exactly what the distributed stack (WAL → Kafka → pipeline → outbox →
 *     Postgres read models) published, attempt by attempt.
 *
 * Timing fidelity against the faithful simulation is then reported, and explained, separately.
 */

/** A row of `ingestion.frames`: the evidence the pipeline stores for every mirrored record. */
export type EvidenceRow = {
  readonly charger_id: string;
  readonly connection_id: string;
  readonly seq: number;
  readonly received_at: string;
  readonly kind: string;
  readonly direction: string | null;
  readonly raw: string | null;
  readonly detail: Record<string, unknown>;
};

/** What the live driver did, per charger, written by `cli/live.ts`. */
export type LiveManifest = {
  readonly scenario: string;
  readonly seed: number;
  readonly chargers: readonly {
    readonly chargerId: string;
    readonly version: string;
    readonly connections: number;
    readonly callsSent: number;
    /** The webhooks published for this charger's card payments, when the scenario has them. */
    readonly webhooks?: readonly PublishedWebhook[];
  }[];
};

/** Code-point order: deterministic everywhere, unlike locale collation. */
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback: number): number => (typeof v === 'number' ? v : fallback);

/**
 * The order the gateway mirrored the rows in. Within a connection that is `seq`, which the gateway
 * assigns and which is authoritative. Receive times are not: the wall clock can step backwards, and
 * a live run measured a frame stamped 13 ms before its predecessor. Ordering by receive time then
 * invented a mirror gap that the live pipeline, reading in Kafka order, never saw. Receive time
 * only interleaves a charger's connections: a merge of per-connection `seq` runs, taking the
 * earliest head each time.
 */
export const mirrorOrder = (rows: readonly EvidenceRow[]): EvidenceRow[] => {
  const runs = new Map<string, Map<string, EvidenceRow[]>>();
  for (const r of rows) {
    const byConnection = runs.get(r.charger_id) ?? new Map<string, EvidenceRow[]>();
    runs.set(r.charger_id, byConnection);
    const run = byConnection.get(r.connection_id) ?? [];
    byConnection.set(r.connection_id, run);
    run.push(r);
  }
  const out: EvidenceRow[] = [];
  for (const charger of [...runs.keys()].sort(byCode)) {
    const heads = [...(runs.get(charger)?.values() ?? [])].map((run) => ({
      run: [...run].sort((a, b) => a.seq - b.seq),
      at: 0,
    }));
    for (;;) {
      let best: (typeof heads)[number] | undefined;
      for (const h of heads) {
        const row = h.run[h.at];
        const top = best?.run[best.at];
        if (!row) continue;
        const dt = top ? Date.parse(row.received_at) - Date.parse(top.received_at) : -1;
        if (dt < 0 || (dt === 0 && top && byCode(row.connection_id, top.connection_id) < 0)) best = h;
      }
      const next = best?.run[best.at];
      if (!best || !next) break;
      out.push(next);
      best.at++;
    }
  }
  return out;
};

/** Evidence rows back into `ocpp.frames.v1` records, in the order the gateway mirrored them. */
export const toFrameRecords = (rows: readonly EvidenceRow[]): OcppFrameRecordV1[] =>
  mirrorOrder(rows).map((r): OcppFrameRecordV1 => {
    const common = {
      v: 1,
      chargerId: r.charger_id,
      connectionId: r.connection_id,
      seq: r.seq,
      at: r.received_at,
    } as const;
    switch (r.kind) {
      case 'Frame':
        return {
          ...common,
          kind: 'Frame',
          direction: r.direction === 'CsmsToCharger' ? 'CsmsToCharger' : 'ChargerToCsms',
          raw: r.raw ?? '',
        };
      case 'ConnectionOpened':
        return { ...common, kind: 'ConnectionOpened', protocol: str(r.detail['subprotocol'], 'ocpp1.6') };
      case 'ConnectionClosed':
        // The initiator is not part of the evidence and does not affect processing.
        return {
          ...common,
          kind: 'ConnectionClosed',
          code: num(r.detail['code'], 1006),
          reason: str(r.detail['reason'], ''),
          initiator: 'Gateway',
        };
      default:
        return {
          ...common,
          kind: 'MirrorGap',
          fromSeq: num(r.detail['fromSeq'], 0),
          toSeq: num(r.detail['toSeq'], 0),
          reason: 'NotRecorded',
        };
    }
  });

/** A CALL the charger sent: what a live run counts, and what a published webhook follows. */
const isChargerCall = (kind: string, direction: string | null, raw: string | null): boolean => {
  if (kind !== 'Frame' || direction !== 'ChargerToCsms' || raw === null) return false;
  try {
    const frame: unknown = JSON.parse(raw);
    return Array.isArray(frame) && frame[0] === 2;
  } catch {
    return false;
  }
};
const isCall = (r: EvidenceRow): boolean => isChargerCall(r.kind, r.direction, r.raw);

/** One step of a replay: frames for the evidence pipeline, or payment facts for payment-assurance. */
export type DeliveryStep =
  { readonly frames: readonly OcppFrameRecordV1[] } | { readonly payments: readonly PaymentEventV1[] };

/**
 * The stored frames and the published webhooks, in the order a live run sent them: each charger's
 * frames in mirror order, and each webhook just before the CALL that came after it (`afterCalls`).
 * Payment-assurance's answers don't depend on how webhooks and attempts interleave, as long as no
 * fact arrives a retention period behind its station's clock; this order is the one live ran.
 */
export const deliveryOrder = (
  records: readonly OcppFrameRecordV1[],
  manifest: LiveManifest,
): DeliveryStep[] => {
  const hooks = new Map(manifest.chargers.map((c) => [c.chargerId, c.webhooks ?? []]));
  const steps: DeliveryStep[] = [];
  let frames: OcppFrameRecordV1[] = [];
  const pay = (events: readonly PaymentEventV1[]) => {
    if (events.length === 0) return;
    if (frames.length > 0) steps.push({ frames });
    frames = [];
    steps.push({ payments: events });
  };
  let charger: string | null = null;
  let calls = 0;
  let next = 0;
  const due = (upTo: number) => {
    const list = hooks.get(charger ?? '') ?? [];
    const events: PaymentEventV1[] = [];
    for (let h = list[next]; h && h.afterCalls <= upTo; h = list[++next]) events.push(h.event);
    pay(events);
  };
  const finishCharger = () => {
    if (charger !== null) due(Number.POSITIVE_INFINITY);
  };
  for (const r of records) {
    if (r.chargerId !== charger) {
      finishCharger();
      charger = r.chargerId;
      calls = 0;
      next = 0;
    }
    if (isChargerCall(r.kind, r.kind === 'Frame' ? r.direction : null, r.kind === 'Frame' ? r.raw : null)) {
      due(calls);
      calls++;
    }
    frames.push(r);
  }
  finishCharger();
  if (frames.length > 0) steps.push({ frames });
  // A charger whose webhooks have no frames at all still gets them.
  const seen = new Set(records.map((r) => r.chargerId));
  for (const [id, list] of hooks)
    if (!seen.has(id) && list.length > 0) steps.push({ payments: list.map((h) => h.event) });
  return steps;
};

/** Problems with the evidence of a live run; empty when it is complete. */
export const checkCompleteness = (rows: readonly EvidenceRow[], manifest: LiveManifest): string[] => {
  const problems: string[] = [];
  for (const c of manifest.chargers) {
    const mine = rows.filter((r) => r.charger_id === c.chargerId);
    const calls = mine.filter(isCall).length;
    if (calls !== c.callsSent) problems.push(`${c.chargerId}: sent ${c.callsSent} CALLs, ${calls} stored`);
    const byConnection = Map.groupBy(mine, (r) => r.connection_id);
    if (byConnection.size !== c.connections)
      problems.push(`${c.chargerId}: opened ${c.connections} connection(s), ${byConnection.size} stored`);
    for (const [id, records] of byConnection) {
      const seqs = records.map((r) => r.seq).sort((a, b) => a - b);
      const gapFree = seqs.every((s, i) => s === i);
      if (!gapFree) problems.push(`${id}: sequence is not gap-free from 0 (${seqs.length} records)`);
      const first = records.find((r) => r.seq === 0);
      const last = records.find((r) => r.seq === seqs.at(-1));
      if (first?.kind !== 'ConnectionOpened') problems.push(`${id}: does not start with ConnectionOpened`);
      if (last?.kind !== 'ConnectionClosed') problems.push(`${id}: does not end with ConnectionClosed`);
    }
    const gaps = mine.filter((r) => r.kind === 'MirrorGap').length;
    if (gaps > 0) problems.push(`${c.chargerId}: ${gaps} gateway buffer gap(s) recorded`);
  }
  const known = new Set(manifest.chargers.map((c) => c.chargerId));
  const strangers = new Set(rows.map((r) => r.charger_id).filter((id) => !known.has(id)));
  if (strangers.size > 0)
    problems.push(`evidence for chargers outside this run: ${[...strangers].join(', ')}`);
  return problems;
};

/**
 * An attempt as a consumer sees it, evidence included, for comparing live with replay: equal
 * evidence means equal charger-event seqs.
 */
export const attemptKey = (a: AttemptView): string =>
  JSON.stringify([
    a.attemptId,
    a.evseId,
    a.connectorId,
    a.startedAt,
    a.trigger,
    a.first,
    a.status,
    a.decidedAt,
    a.failureReason,
    a.energyWh,
    a.chargingDurationMs,
    a.sessionId,
    a.policyVersion,
    a.evidence,
  ]);

/**
 * The answer a failure gives, for comparing live with replay. Revision and evidence are left out:
 * they can legitimately differ when a late fact lands on a different side of an attempt in the two
 * runs (docs/specs/fault-attribution.md §4).
 */
export const answerKey = (f: FailureView): string =>
  JSON.stringify([
    f.attemptId,
    f.chargerId,
    f.evseId,
    f.failureReason,
    f.startedAt,
    f.decidedAt,
    f.domain,
    f.unknownReason,
    f.confidence,
    f.mrecCode,
    f.mrecUnmappedReason,
    f.rule,
    f.nextAction,
    f.policyVersion,
  ]);
