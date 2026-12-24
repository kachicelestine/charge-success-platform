import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type {
  DiagnosisReadModel,
  FailureCount,
  FailureFilter,
  FailureView,
} from '../../application/ports/diagnosis-read-model.ts';
import type {
  ConcurrencyConflict,
  DiagnosisTransaction,
  DiagnosisUnitOfWork,
} from '../../application/ports/diagnosis-store.ts';
import type { StationDiagnosis } from '../../domain/station-diagnosis.ts';
import {
  failureSnapshot,
  type OutboundMessage,
  toFailureView,
  toIntegrationEvents,
} from './contract-mapper.ts';

/** Compared as instants, so "…00Z" and "…00.000Z" bounds behave the same. */
const inRange = (t: string, f: { readonly from: string; readonly to: string }) => {
  const ms = Date.parse(t);
  return ms >= Date.parse(f.from) && ms < Date.parse(f.to);
};
/** Code-unit order: the same as Postgres COLLATE "C". */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In-memory unit of work + read model. Nothing is visible until the work commits. Transactions run
 * one at a time, so a version check and the commit after it can't interleave with another
 * transaction's: two saves at the same version can't both win.
 */
export class InMemoryDiagnosisStore implements DiagnosisUnitOfWork, DiagnosisReadModel {
  readonly diagnoses = new Map<ChargerId, StationDiagnosis>();
  readonly outbox: OutboundMessage[] = [];
  readonly views = new Map<string, FailureView>();
  private tail: Promise<unknown> = Promise.resolve();

  run<T, E>(work: (tx: DiagnosisTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const done = this.tail.then(() => this.runAlone(work));
    this.tail = done.catch(() => undefined);
    return done;
  }

  private async runAlone<T, E>(
    work: (tx: DiagnosisTransaction) => Promise<Result<T, E>>,
  ): Promise<Result<T, E>> {
    const diagnoses = new Map<ChargerId, StationDiagnosis>();
    const outbox: OutboundMessage[] = [];
    const views = new Map<string, FailureView>();
    const tx: DiagnosisTransaction = {
      loadDiagnosis: async (id) => diagnoses.get(id) ?? this.diagnoses.get(id) ?? null,
      saveDiagnosis: async (state, expectedVersion): Promise<Result<void, ConcurrencyConflict>> => {
        const current = diagnoses.get(state.chargerId) ?? this.diagnoses.get(state.chargerId);
        if ((current?.version ?? 0) !== expectedVersion)
          return err({ kind: 'ConcurrencyConflict', chargerId: state.chargerId });
        diagnoses.set(state.chargerId, { ...state, version: expectedVersion + 1 });
        return ok(undefined);
      },
      appendToOutbox: async (chargerId, events) => {
        outbox.push(...toIntegrationEvents(chargerId, events));
      },
      project: async (chargerId, events) => {
        for (const e of events) {
          const view = toFailureView(failureSnapshot(chargerId, e.failure));
          const current = views.get(view.attemptId) ?? this.views.get(view.attemptId);
          if (!current || current.revision < view.revision) views.set(view.attemptId, view);
        }
      },
    };
    const result = await work(tx);
    if (result.ok) {
      for (const [k, v] of diagnoses) this.diagnoses.set(k, v);
      this.outbox.push(...outbox);
      for (const [k, v] of views) this.views.set(k, v);
    }
    return result;
  }

  async stations(): Promise<readonly ChargerId[]> {
    return [...this.diagnoses.keys()].sort(byCode);
  }

  async counts(f: Omit<FailureFilter, 'limit' | 'domain'>): Promise<readonly FailureCount[]> {
    const by = new Map<string, FailureCount>();
    for (const v of this.views.values()) {
      if (!inRange(v.startedAt, f) || (f.chargerId !== undefined && v.chargerId !== f.chargerId)) continue;
      const k = `${v.domain}|${v.rule}`;
      by.set(k, { domain: v.domain, rule: v.rule, count: (by.get(k)?.count ?? 0) + 1 });
    }
    return [...by.values()].sort((a, b) => byCode(a.domain, b.domain) || byCode(a.rule, b.rule));
  }

  async failures(f: FailureFilter): Promise<readonly FailureView[]> {
    return [...this.views.values()]
      .filter(
        (v) =>
          inRange(v.startedAt, f) &&
          (f.chargerId === undefined || v.chargerId === f.chargerId) &&
          (f.domain === undefined || v.domain === f.domain),
      )
      .sort((a, b) => byCode(b.startedAt, a.startedAt) || byCode(b.attemptId, a.attemptId))
      .slice(0, f.limit);
  }
}
