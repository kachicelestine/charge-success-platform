import { type ChargerId, ok, type Result } from '@csp/shared-kernel';
import type { PaymentPolicy } from '../../domain/policy.ts';
import { applyInputs, emptyStationPayments, type PaymentInput } from '../../domain/station-payments.ts';
import type { ConcurrencyConflict, PaymentsUnitOfWork } from '../ports/payments-store.ts';

export type AssurePayments = {
  readonly chargerId: ChargerId;
  readonly inputs: readonly PaymentInput[];
};

type Deps = { readonly uow: PaymentsUnitOfWork; readonly policy: PaymentPolicy };

/** What one command did: events emitted, and facts it counted but couldn't apply. */
export type Assured = {
  readonly emitted: number;
  /** Facts too late to count: before the prune horizon, or for a retired hold. */
  readonly late: number;
  /** Facts refused because their hold was full. */
  readonly refused: number;
};

/**
 * Use case: fold one station's inputs (payment facts, attempt and session snapshots, a tick or a
 * flush) into its StationPayments, then save the aggregate, the outbox and the read model in one
 * transaction. Orchestration only.
 */
export const assurePayments =
  (deps: Deps) =>
  async (cmd: AssurePayments): Promise<Result<Assured, ConcurrencyConflict>> =>
    deps.uow.run(async (tx) => {
      const loaded = (await tx.loadPayments(cmd.chargerId)) ?? emptyStationPayments(cmd.chargerId);
      const r = applyInputs(loaded, cmd.inputs, deps.policy);
      if (r.state === loaded) return ok({ emitted: 0, late: 0, refused: 0 }); // every input was a replay
      const saved = await tx.savePayments(r.state, loaded.version);
      if (!saved.ok) return saved;
      await tx.appendToOutbox(cmd.chargerId, r.events);
      await tx.project(cmd.chargerId, r.events);
      return ok({
        emitted: r.events.length,
        late: r.state.lateFacts - loaded.lateFacts,
        refused: r.state.refusedFacts - loaded.refusedFacts,
      });
    });

const each = async (
  deps: Deps,
  stations: readonly { readonly chargerId: ChargerId; readonly input: PaymentInput }[],
): Promise<Result<{ readonly emitted: number }, ConcurrencyConflict>> => {
  const run = assurePayments(deps);
  let emitted = 0;
  for (const s of stations) {
    const r = await run({ chargerId: s.chargerId, inputs: [s.input] });
    if (!r.ok) return r;
    emitted += r.value.emitted;
  }
  return ok({ emitted });
};

/** Use case: check every hold whose deadline can be known, at every station, when the source is finished. */
export const flushAllPayments = (deps: Deps) => async () =>
  each(
    deps,
    (await deps.uow.stations()).map((chargerId) => ({ chargerId, input: { kind: 'Flush' } as const })),
  );

/**
 * Use case: tick stations that have been quiet for the policy's `quietForMs` with a hold still to
 * check, moving each one's audit clock that far on (spec §8): past its last event, then past its
 * last tick, so a hold due an hour after the last event is reached in three quiet periods. Run on a
 * timer by the pipeline; offline runs flush instead.
 */
export const tickQuietStations = (deps: Deps) => async () =>
  each(
    deps,
    (await deps.uow.quietStations(deps.policy.quietForMs)).map((q) => ({
      chargerId: q.chargerId,
      input: { kind: 'Tick', at: (q.clock + deps.policy.quietForMs) as typeof q.clock } as const,
    })),
  );
