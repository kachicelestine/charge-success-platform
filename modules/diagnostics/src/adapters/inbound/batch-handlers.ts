import type { ContractValidator, Topic } from '@csp/event-contracts';
import { ChargerId } from '@csp/shared-kernel';
import type { Diagnose } from '../../application/commands/diagnose.ts';
import type { ConcurrencyConflict } from '../../application/ports/diagnosis-store.ts';
import type { DiagnosisInput } from '../../domain/station-diagnosis.ts';
import { toFact, toFailedAttempt, toSupply } from './fact-mapper.ts';

type UseCase = (
  cmd: Diagnose,
) => Promise<{ ok: true; value: { emitted: number } } | { ok: false; error: ConcurrencyConflict }>;

export type InboundMessage = { readonly key: string | null; readonly value: string };
type Deps = {
  readonly apply: UseCase;
  readonly contracts: ContractValidator;
  readonly onInvalid?: (reason: string, message: InboundMessage) => void;
};

/**
 * Validate against the contract, map, group by station in order, apply once per station. A tolerant
 * handler lets through values an extensible enum doesn't list yet, for its mapper to read.
 */
const handler =
  <T extends Topic>(
    topic: T,
    map: (
      value: never,
    ) => { readonly chargerId: string; readonly input: DiagnosisInput } | { readonly invalid: string } | null,
    opts: { readonly tolerant?: boolean } = {},
  ) =>
  (deps: Deps) =>
  async (messages: readonly InboundMessage[]) => {
    const byCharger = new Map<string, DiagnosisInput[]>();
    let invalid = 0;
    for (const m of messages) {
      let json: unknown;
      try {
        json = JSON.parse(m.value);
      } catch {
        invalid++;
        deps.onInvalid?.('NotJson', m);
        continue;
      }
      const checked =
        opts.tolerant === true ? deps.contracts.read(topic, json) : deps.contracts.check(topic, json);
      if (!checked.ok) {
        invalid++;
        deps.onInvalid?.(checked.error.errors.join('; '), m);
        continue;
      }
      const mapped = map(checked.value as never);
      if (mapped === null) continue; // valid, but nothing to diagnose
      if ('invalid' in mapped) {
        invalid++;
        deps.onInvalid?.(mapped.invalid, m);
        continue;
      }
      const list = byCharger.get(mapped.chargerId) ?? [];
      list.push(mapped.input);
      byCharger.set(mapped.chargerId, list);
    }
    let emitted = 0;
    for (const [raw, inputs] of byCharger) {
      const id = ChargerId(raw);
      if (!id.ok) continue;
      const r = await deps.apply({ chargerId: id.value, inputs });
      if (!r.ok) throw new Error(`StationDiagnosis ${raw} was saved by another writer`);
      emitted += r.value.emitted;
    }
    return { emitted, invalid, chargers: byCharger.size };
  };

/** Inbound adapter for `charger-events.v1`: the evidence. */
export const createDiagnosisChargerEventsHandler = handler(
  'charger-events.v1',
  (e: Parameters<typeof toFact>[0]) => {
    const fact = toFact(e);
    return fact ? { chargerId: e.chargerId, input: { kind: 'Fact', fact } } : { invalid: 'UnparseableTime' };
  },
);

/**
 * Inbound adapter for `signals.v1`: charger-health's supply verdicts (attribution/v2 reads them). A
 * tolerant reader: a verdict this policy doesn't know reads as `Unknown` (fault-attribution spec §2).
 */
export const createDiagnosisSignalsHandler = handler(
  'signals.v1',
  (e: Parameters<typeof toSupply>[0]) => {
    const mapped = toSupply(e);
    return mapped.kind === 'Supply'
      ? { chargerId: e.chargerId, input: { kind: 'Supply', seq: mapped.seq, supply: mapped.supply } }
      : { invalid: mapped.reason };
  },
  { tolerant: true },
);

/** Inbound adapter for `attempts.v1`: the failures to explain. */
export const createDiagnosisAttemptsHandler = handler(
  'attempts.v1',
  (e: Parameters<typeof toFailedAttempt>[0]) => {
    const mapped = toFailedAttempt(e);
    return mapped.kind === 'Attempt'
      ? {
          chargerId: e.chargerId,
          input: { kind: 'Attempt', seq: mapped.seq, at: mapped.at, failed: mapped.failed },
        }
      : { invalid: mapped.reason };
  },
);
