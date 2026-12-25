import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { gradeRealCharger } from '../src/ground-truth/real-charger.ts';
import { PLAN } from '../src/real-charger/plan.ts';
import { type RealChargerTrace, replayEvidence } from '../src/real-charger/trace.ts';

/**
 * A golden trace (ADR 0024): every record the gateway stored while EVerest, behind it, charged
 * against CitrineOS through the five scenarios, recorded by the CI job. Replaying it needs no
 * Docker, so any change to ingestion, sessions or diagnostics is held to frames that charger software
 * and a CSMS written by others exchanged.
 */
const TRACE = JSON.parse(
  readFileSync(
    new URL('./fixtures/real-charger/everest-2025.6.1-citrineos-2.1.0.json', import.meta.url),
    'utf8',
  ),
) as RealChargerTrace;

describe('the recorded real-charger trace', () => {
  it('holds every scenario of the plan, in order, from one charger', () => {
    expect(TRACE.runs.map((r) => r.name)).toEqual(PLAN.map((s) => s.name));
    expect(new Set(TRACE.rows.map((r) => r.charger_id))).toEqual(new Set([TRACE.chargerId]));
  });

  it('is one OCPP 2.1 connection, held for the whole run, gap-free and without buffer gaps', () => {
    // The CSMS chose the subprotocol (ADR 0001): ingestion reads 2.1 with its 2.0.1 translator.
    const opened = TRACE.rows.filter((r) => r.kind === 'ConnectionOpened');
    expect(opened.map((r) => r.detail['subprotocol'])).toEqual(['ocpp2.1']);
    expect(TRACE.rows.filter((r) => r.kind === 'ConnectionClosed' || r.kind === 'MirrorGap')).toEqual([]);
    const seqs = TRACE.rows.map((r) => r.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(seqs.map((_, i) => i));
  });

  it('replayed in memory, gives every scenario its expected answer, one attempt each', async () => {
    const { attempts, failures } = await replayEvidence(TRACE.rows, TRACE.chargerId, TRACE.runs);
    const graded = gradeRealCharger(TRACE.runs, attempts, failures);
    expect(graded.filter((g) => !g.ok).map((g) => `${g.name}: ${g.why}`)).toEqual([]);
    expect(graded.map((g) => [g.name, g.attempts])).toEqual(PLAN.map((s) => [s.name, 1]));
  });
});
