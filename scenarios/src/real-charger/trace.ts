import type { AttemptView } from '@csp/charging-sessions';
import type { FailureView } from '@csp/diagnostics';
import { type EvidenceRow, toFrameRecords } from '../evidence-replay.ts';
import { createOfflinePipeline } from '../offline-pipeline.ts';

/** One scenario as the driver ran it: [from, to) in wall-clock time, which the charger shares. */
export type Run = { readonly name: string; readonly from: string; readonly to: string };

/**
 * A recorded real-charger run (ADR 0024): every record the gateway stored for the charger, and when
 * each scenario played. Replaying one needs no Docker, so the unit tests hold today's pipeline to
 * frames that real charger software and a real CSMS exchanged.
 */
export type RealChargerTrace = {
  readonly v: 1;
  /** What produced it: the images, and the CI run. */
  readonly recordedBy: string;
  readonly chargerId: string;
  readonly runs: readonly Run[];
  readonly rows: readonly EvidenceRow[];
};

export type Replayed = {
  readonly attempts: readonly AttemptView[];
  readonly failures: readonly FailureView[];
};

const DAY_MS = 86_400_000;

/**
 * The attempts and failure answers the in-memory pipeline gives for the stored evidence, over the
 * runs' days. Not flushed: like the live stack, diagnostics answers only what charger time closed.
 */
export const replayEvidence = async (
  rows: readonly EvidenceRow[],
  chargerId: string,
  runs: readonly Run[],
): Promise<Replayed> => {
  const first = runs[0];
  const last = runs.at(-1);
  if (first === undefined || last === undefined) throw new Error('a trace needs at least one run');
  const pipeline = createOfflinePipeline();
  await pipeline.push(toFrameRecords(rows.filter((r) => r.charger_id === chargerId)));
  const from = new Date(Date.parse(first.from) - DAY_MS).toISOString();
  const to = new Date(Date.parse(last.to) + DAY_MS).toISOString();
  const attempts = await pipeline.queries.charging.attempts({ from, to, chargerId, limit: 500 });
  const failures = await pipeline.queries.diagnosis.failures({ from, to, chargerId, limit: 500 });
  return { attempts, failures };
};
