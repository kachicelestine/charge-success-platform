import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type {
  FindingCount,
  FindingFilter,
  FindingsReadModel,
  FindingView,
} from '../../application/ports/findings-read-model.ts';
import type {
  ConcurrencyConflict,
  PaymentsTransaction,
  PaymentsUnitOfWork,
  QuietStation,
} from '../../application/ports/payments-store.ts';
import type { PaymentPolicy } from '../../domain/policy.ts';
import { clockOf, nextCheckAt, type StationPayments } from '../../domain/station-payments.ts';
import { findingSnapshot, type OutboundMessage, toIntegrationEvents } from './contract-mapper.ts';

/** Compared as instants, so "…00Z" and "…00.000Z" bounds behave the same. */
const inRange = (t: string, f: { readonly from: string; readonly to: string }) => {
  const ms = Date.parse(t);
  return ms >= Date.parse(f.from) && ms < Date.parse(f.to);
};
/** Code-unit order: the same as Postgres COLLATE "C". */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In-memory unit of work + read model, for the offline pipeline and tests. Nothing is visible until
 * the work commits; transactions run one at a time, so two saves at the same version can't both
 * win. `now` is the store's own clock (real time), read only to find quiet stations.
 */
export class InMemoryPaymentsStore implements PaymentsUnitOfWork, FindingsReadModel {
  readonly payments = new Map<ChargerId, StationPayments>();
  readonly outbox: OutboundMessage[] = [];
  readonly views = new Map<string, FindingView>();
  private readonly touched = new Map<ChargerId, number>();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly policy: PaymentPolicy;
  private readonly now: () => number;

  constructor(policy: PaymentPolicy, now: () => number = Date.now) {
    this.policy = policy;
    this.now = now;
  }

  run<T, E>(work: (tx: PaymentsTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const done = this.tail.then(() => this.runAlone(work));
    this.tail = done.catch(() => undefined);
    return done;
  }

  private async runAlone<T, E>(
    work: (tx: PaymentsTransaction) => Promise<Result<T, E>>,
  ): Promise<Result<T, E>> {
    const payments = new Map<ChargerId, StationPayments>();
    const outbox: OutboundMessage[] = [];
    const views = new Map<string, FindingView>();
    const tx: PaymentsTransaction = {
      loadPayments: async (id) => payments.get(id) ?? this.payments.get(id) ?? null,
      savePayments: async (state, expectedVersion): Promise<Result<void, ConcurrencyConflict>> => {
        const current = payments.get(state.chargerId) ?? this.payments.get(state.chargerId);
        if ((current?.version ?? 0) !== expectedVersion)
          return err({ kind: 'ConcurrencyConflict', chargerId: state.chargerId });
        payments.set(state.chargerId, { ...state, version: expectedVersion + 1 });
        return ok(undefined);
      },
      appendToOutbox: async (chargerId, events) => {
        outbox.push(...toIntegrationEvents(chargerId, events));
      },
      project: async (chargerId, events) => {
        for (const e of events) {
          const view = findingSnapshot(chargerId, e.finding);
          const current = views.get(view.findingId) ?? this.views.get(view.findingId);
          if (!current || current.revision < view.revision) views.set(view.findingId, view);
        }
      },
    };
    const result = await work(tx);
    if (result.ok) {
      for (const [k, v] of payments) {
        this.payments.set(k, v);
        this.touched.set(k, this.now());
      }
      this.outbox.push(...outbox);
      for (const [k, v] of views) this.views.set(k, v);
    }
    return result;
  }

  async stations(): Promise<readonly ChargerId[]> {
    return [...this.payments.keys()].sort(byCode);
  }

  async quietStations(quietForMs: number): Promise<readonly QuietStation[]> {
    const now = this.now();
    const quiet: QuietStation[] = [];
    for (const [chargerId, s] of this.payments) {
      const clock = clockOf(s);
      if (clock === null || nextCheckAt(s, this.policy) === null) continue;
      if (now - (this.touched.get(chargerId) ?? 0) >= quietForMs) quiet.push({ chargerId, clock });
    }
    return quiet.sort((a, b) => byCode(a.chargerId, b.chargerId));
  }

  async counts(f: Omit<FindingFilter, 'limit' | 'kind' | 'status'>): Promise<readonly FindingCount[]> {
    const by = new Map<string, FindingCount>();
    for (const v of this.views.values()) {
      if (!inRange(v.placedAt, f) || (f.chargerId !== undefined && v.chargerId !== f.chargerId)) continue;
      const k = `${v.kind}|${v.status}|${v.currency}`;
      const c = by.get(k);
      by.set(k, {
        kind: v.kind,
        status: v.status,
        currency: v.currency,
        count: (c?.count ?? 0) + 1,
        refundMinor: (c?.refundMinor ?? 0) + v.recommendation.refundMinor,
        releaseMinor: (c?.releaseMinor ?? 0) + v.recommendation.releaseMinor,
      });
    }
    return [...by.values()].sort(
      (a, b) => byCode(a.kind, b.kind) || byCode(a.status, b.status) || byCode(a.currency, b.currency),
    );
  }

  async findings(f: FindingFilter): Promise<readonly FindingView[]> {
    return [...this.views.values()]
      .filter(
        (v) =>
          inRange(v.placedAt, f) &&
          (f.chargerId === undefined || v.chargerId === f.chargerId) &&
          (f.kind === undefined || v.kind === f.kind) &&
          (f.status === undefined || v.status === f.status),
      )
      .sort((a, b) => byCode(b.placedAt, a.placedAt) || byCode(b.findingId, a.findingId))
      .slice(0, f.limit);
  }
}
