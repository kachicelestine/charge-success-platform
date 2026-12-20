import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type {
  AttemptFilter,
  AttemptView,
  ChargingReadModel,
  Range,
} from '../../application/ports/charging-read-model.ts';
import type {
  ChargingTransaction,
  ChargingUnitOfWork,
  ConcurrencyConflict,
} from '../../application/ports/charging-store.ts';
import { countOutcome, emptyCounts, type OutcomeCounts } from '../../domain/metrics.ts';
import type { NumberedEvent, StationActivity } from '../../domain/station-activity.ts';
import {
  attemptSnapshot,
  type OutboundMessage,
  toAttemptView,
  toIntegrationEvents,
} from './contract-mapper.ts';

/** Compared as instants, like timestamptz, so "…00Z" and "…00.000Z" bounds behave the same. */
const inRange = (t: string, r: Range) => {
  const ms = Date.parse(t);
  return ms >= Date.parse(r.from) && ms < Date.parse(r.to);
};
/** Code-unit order: the same as Postgres COLLATE "C", so both adapters sort identically. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In-memory unit of work + read model with the same semantics as the Postgres adapter
 * (the shared contract suite runs against both).
 */
export class InMemoryChargingStore implements ChargingUnitOfWork, ChargingReadModel {
  readonly activities = new Map<ChargerId, StationActivity>();
  readonly outbox: OutboundMessage[] = [];
  readonly views = new Map<string, AttemptView>();
  private readonly policyVersion: string;

  constructor(policyVersion: string) {
    this.policyVersion = policyVersion;
  }

  async run<T, E>(work: (tx: ChargingTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const activities = new Map<ChargerId, StationActivity>();
    const outbox: OutboundMessage[] = [];
    const views = new Map<string, AttemptView>();
    const tx: ChargingTransaction = {
      loadActivity: async (id) => activities.get(id) ?? this.activities.get(id) ?? null,
      saveActivity: async (state, expectedVersion): Promise<Result<void, ConcurrencyConflict>> => {
        const current = activities.get(state.chargerId) ?? this.activities.get(state.chargerId);
        if ((current?.version ?? 0) !== expectedVersion)
          return err({ kind: 'ConcurrencyConflict', chargerId: state.chargerId });
        activities.set(state.chargerId, { ...state, version: expectedVersion + 1 });
        return ok(undefined);
      },
      appendToOutbox: async (chargerId, events) => {
        outbox.push(...toIntegrationEvents(chargerId, events, this.policyVersion));
      },
      project: async (chargerId, events: readonly NumberedEvent[]) => {
        for (const e of events) {
          if (e.type === 'SessionStarted' || e.type === 'SessionEnded') continue;
          const view = toAttemptView(attemptSnapshot(chargerId, e.attempt, this.policyVersion));
          views.set(view.attemptId, view);
        }
      },
    };
    const result = await work(tx);
    if (result.ok) {
      for (const [k, v] of activities) this.activities.set(k, v);
      this.outbox.push(...outbox);
      for (const [k, v] of views) this.views.set(k, v);
    }
    return result;
  }

  private select(r: Range & { readonly chargerId?: string }): AttemptView[] {
    return [...this.views.values()].filter(
      (v) => inRange(v.startedAt, r) && (r.chargerId === undefined || v.chargerId === r.chargerId),
    );
  }

  async counts(r: Range & { readonly chargerId?: string }): Promise<OutcomeCounts> {
    return this.select(r).reduce(countOutcome, emptyCounts);
  }

  async countsByCharger(r: Range) {
    const by = new Map<string, OutcomeCounts>();
    for (const v of this.select(r)) by.set(v.chargerId, countOutcome(by.get(v.chargerId) ?? emptyCounts, v));
    return [...by].sort(([a], [b]) => byCode(a, b)).map(([chargerId, counts]) => ({ chargerId, counts }));
  }

  async countsByDay(r: Range & { readonly chargerId?: string }) {
    const by = new Map<string, OutcomeCounts>();
    for (const v of this.select(r)) {
      const day = v.startedAt.slice(0, 10);
      by.set(day, countOutcome(by.get(day) ?? emptyCounts, v));
    }
    return [...by].sort(([a], [b]) => byCode(a, b)).map(([day, counts]) => ({ day, counts }));
  }

  async attempts(f: AttemptFilter): Promise<readonly AttemptView[]> {
    return this.select(f)
      .filter((v) => f.status === undefined || v.status === f.status)
      .sort((a, b) => byCode(b.startedAt, a.startedAt) || byCode(b.attemptId, a.attemptId))
      .slice(0, f.limit);
  }

  async failureReasons(r: Range & { readonly chargerId?: string; readonly firstOnly?: boolean }) {
    const by = new Map<string, number>();
    for (const v of this.select(r)) {
      if (v.status !== 'Failed' || (r.firstOnly && !v.first)) continue;
      const reason = v.failureReason ?? 'Unknown';
      by.set(reason, (by.get(reason) ?? 0) + 1);
    }
    return [...by]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || byCode(a.reason, b.reason));
  }
}
