import { type ChargerId, err, ok, type Result } from '@csp/shared-kernel';
import type { ConcurrencyConflict } from '../../application/ports/health-store.ts';
import type {
  PowerReadModel,
  SessionPowerFilter,
  SessionPowerView,
} from '../../application/ports/power-read-model.ts';
import type { PowerTransaction, PowerUnitOfWork } from '../../application/ports/power-store.ts';
import type { StationPower } from '../../domain/station-power.ts';
import {
  type OutboundSignal,
  sessionPowerV1,
  toSessionPowerView,
  toSignalEvents,
} from './power-contract-mapper.ts';

/** Compared as instants, so "…00Z" and "…00.000Z" bounds behave the same. */
const inRange = (t: string, f: SessionPowerFilter) => {
  const ms = Date.parse(t);
  return ms >= Date.parse(f.from) && ms < Date.parse(f.to);
};
/** Code-unit order: the same as Postgres COLLATE "C". */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In-memory unit of work + read model for StationPower. Nothing is visible until the work commits,
 * and transactions run one at a time, so two saves at the same version can't both win.
 */
export class InMemoryPowerStore implements PowerUnitOfWork, PowerReadModel {
  readonly stations = new Map<ChargerId, StationPower>();
  readonly outbox: OutboundSignal[] = [];
  readonly views = new Map<string, SessionPowerView>();
  private tail: Promise<unknown> = Promise.resolve();

  run<T, E>(work: (tx: PowerTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const done = this.tail.then(() => this.runAlone(work));
    this.tail = done.catch(() => undefined);
    return done;
  }

  private async runAlone<T, E>(work: (tx: PowerTransaction) => Promise<Result<T, E>>): Promise<Result<T, E>> {
    const stations = new Map<ChargerId, StationPower>();
    const outbox: OutboundSignal[] = [];
    const views = new Map<string, SessionPowerView>();
    const tx: PowerTransaction = {
      loadPower: async (id) => stations.get(id) ?? this.stations.get(id) ?? null,
      savePower: async (state, expectedVersion): Promise<Result<void, ConcurrencyConflict>> => {
        const current = stations.get(state.chargerId) ?? this.stations.get(state.chargerId);
        if ((current?.version ?? 0) !== expectedVersion)
          return err({ kind: 'ConcurrencyConflict', chargerId: state.chargerId });
        stations.set(state.chargerId, { ...state, version: expectedVersion + 1 });
        return ok(undefined);
      },
      appendToOutbox: async (chargerId, events) => {
        outbox.push(...toSignalEvents(chargerId, events));
      },
      project: async (chargerId, events) => {
        for (const e of events) {
          const key = `${chargerId}:${e.session.sourceSeq}`;
          if (!views.has(key) && !this.views.has(key))
            views.set(key, toSessionPowerView(chargerId, sessionPowerV1(e.session)));
        }
      },
    };
    const result = await work(tx);
    if (result.ok) {
      for (const [k, v] of stations) this.stations.set(k, v);
      this.outbox.push(...outbox);
      for (const [k, v] of views) this.views.set(k, v);
    }
    return result;
  }

  async sessionPower(f: SessionPowerFilter): Promise<readonly SessionPowerView[]> {
    return [...this.views.values()]
      .filter((v) => inRange(v.endedAt, f) && (f.chargerId === undefined || v.chargerId === f.chargerId))
      .sort(
        (a, b) =>
          byCode(b.endedAt, a.endedAt) || byCode(b.chargerId, a.chargerId) || b.sourceSeq - a.sourceSeq,
      )
      .slice(0, f.limit);
  }
}
