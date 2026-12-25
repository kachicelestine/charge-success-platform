/**
 * The real-charger run (ADR 0024): drives EVerest's simulated car and hardware through the scenarios
 * in `real-charger/plan.ts`, waits for the pipeline behind the gateway to decide every attempt and
 * classify every failure, then grades each scenario against its label. It then replays the evidence
 * the pipeline stored through the in-memory pipeline, which must give the same attempts and answers,
 * and writes it as a trace the unit tests replay (TRACE_OUT). Exit code 0 means every scenario got its
 * expected answer and live equals replay. Runs inside the real-charger Compose stack:
 *
 *   docker compose -p csp-real-charger -f infra/compose/compose.yaml -f infra/compose/real-charger.yaml \
 *     run --rm --build real-charger
 *
 * Environment: API_URL, DATABASE_URL, MQTT_HOST, MQTT_PORT, CITRINE_DATABASE_URL, CHARGER_ID, and
 * optionally TRACE_OUT and TRACE_RECORDED_BY.
 */
import { writeFileSync } from 'node:fs';
import type { AttemptView } from '@csp/charging-sessions';
import type { FailureView } from '@csp/diagnostics';
import { createDatabase } from '@csp/platform';
import { answerKey, attemptKey, type EvidenceRow, mirrorOrder } from '../evidence-replay.ts';
import { expectedText, gradeRealCharger } from '../ground-truth/real-charger.ts';
import { publish } from '../real-charger/mqtt.ts';
import { ACCEPTED_TOKEN, messageOf, PLAN } from '../real-charger/plan.ts';
import { type RealChargerTrace, type Run, replayEvidence } from '../real-charger/trace.ts';

const api = process.env['API_URL'] ?? 'http://api:8080';
const broker = {
  host: process.env['MQTT_HOST'] ?? 'everest-mqtt',
  port: Number(process.env['MQTT_PORT'] ?? 1883),
};
const databaseUrl = process.env['DATABASE_URL'] ?? 'postgres://csp:csp-dev-only@postgres:5432/csp';
const citrineUrl =
  process.env['CITRINE_DATABASE_URL'] ?? 'postgres://citrine:citrine@citrine-db:5432/citrine';
const chargerId = process.env['CHARGER_ID'] ?? 'cp001';

const S = 1_000;
const MIN = 60 * S;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One API read, abandoned after 15 s (the request and its body), so a poll can't outlive its deadline. */
const get = async <T>(path: string): Promise<T> => {
  const r = await fetch(`${api}${path}`, { signal: AbortSignal.timeout(15 * S) });
  if (!r.ok) throw new Error(`API ${path} answered ${r.status}`);
  return (await r.json()) as T;
};
/** Polls `probe` every `everyMs` until it returns a value, or fails after `timeoutMs`. */
const until = async <T>(
  what: string | (() => string),
  timeoutMs: number,
  probe: () => Promise<T | null>,
  everyMs = 2 * S,
) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe().catch(() => null);
    if (v !== null) return v;
    if (Date.now() > deadline)
      throw new Error(
        `timed out after ${timeoutMs / S} s waiting for ${typeof what === 'string' ? what : what()}`,
      );
    await sleep(everyMs);
  }
};

type Port = { readonly evseId: number; readonly reported: string | null };
const connectorOne = async () =>
  (await get<{ ports: Port[] }>(`/v1/chargers/${encodeURIComponent(chargerId)}/ports`)).ports.find(
    (p) => p.evseId === 1,
  ) ?? null;

/** Connector 1 free: the car unplugged and the charger back to Available. */
const ready = async () => {
  if ((await connectorOne())?.reported === 'Available') return;
  await publish(broker, [
    { topic: 'everest_external/nodered/1/carsim/cmd/modify_charging_session', payload: 'unplug' },
  ]);
  await until('connector 1 to be Available', 2 * MIN, async () =>
    (await connectorOne())?.reported === 'Available' ? true : null,
  );
};

console.log(`Real charger: EVerest → gateway → CitrineOS (charger ${chargerId})`);
await until(`${chargerId} to boot through the gateway`, 5 * MIN, connectorOne);

// The accepted token, in CitrineOS's own table (its CI seeds the same row the same way).
const citrine = createDatabase({ url: citrineUrl, applicationName: 'csp-real-charger', max: 1 });
await citrine.query(
  `INSERT INTO "Authorizations"
     ("idToken", "idTokenType", status, "tenantId", "isPrepaid", "concurrentTransaction", "createdAt", "updatedAt")
   VALUES ($1, 'ISO14443', 'Accepted', 1, false, false, now(), now())
   ON CONFLICT DO NOTHING`,
  [ACCEPTED_TOKEN],
);
await citrine.close();

const runs: Run[] = [];
for (const scenario of PLAN) {
  await ready();
  const from = new Date().toISOString();
  process.stdout.write(`  ▶ ${scenario.name} … `);
  for (const step of scenario.steps) {
    const m = messageOf(step);
    if (m === null) await sleep(step.kind === 'wait' ? step.ms : 0);
    else await publish(broker, [m]);
  }
  await ready();
  runs.push({ name: scenario.name, from, to: new Date().toISOString() });
  console.log(`${Math.round((Date.parse(runs.at(-1)?.to ?? from) - Date.parse(from)) / S)} s`);
}

// Diagnostics classifies a case once charger time passes its decision by the window, and waits for
// a session's supply verdict: give the heartbeats time, and take the answer once it holds still.
const first = runs[0]?.from ?? new Date().toISOString();
const lastDay = new Date(Date.parse(runs.at(-1)?.to ?? first) + 86_400_000).toISOString().slice(0, 10);
const range = `from=${first.slice(0, 10)}&to=${lastDay}`;
// The consumers run apart, so the port can be free before the attempt shows: wait for one per run.
let waitingFor = 'every attempt decided and every failure classified';
const snapshot = async () => {
  const { attempts } = await get<{ attempts: AttemptView[] }>(
    `/v1/chargers/${encodeURIComponent(chargerId)}/attempts?${range}&limit=200`,
  );
  const mine = attempts.filter((a) => a.startedAt >= first);
  const without = runs.filter((r) => !mine.some((a) => a.startedAt >= r.from && a.startedAt < r.to));
  if (without.length > 0) {
    waitingFor = `an attempt in ${without.map((r) => r.name).join(', ')}`;
    return null;
  }
  waitingFor = 'every attempt decided and every failure classified';
  if (mine.some((a) => a.status === 'Open')) return null;
  const { failures } = await get<{ failures: FailureView[] }>(
    `/v1/failures?${range}&chargerId=${encodeURIComponent(chargerId)}&limit=1000`,
  );
  const failed = mine.filter((a) => a.status === 'Failed');
  if (failed.some((a) => !failures.some((f) => f.attemptId === a.attemptId))) return null;
  const key = JSON.stringify([
    mine.map((a) => [a.attemptId, a.status]),
    failures.map((f) => [f.attemptId, f.revision]),
  ]);
  return { attempts: mine, failures, key };
};
let settled = await until(() => waitingFor, 15 * MIN, snapshot, 10 * S);
for (;;) {
  await sleep(30 * S);
  const again = await until(() => `the answers to hold still (${waitingFor})`, 15 * MIN, snapshot, 10 * S);
  const still = again.key === settled.key;
  settled = again; // the newest view, even when nothing changed
  if (still) break;
}

const graded = gradeRealCharger(runs, settled.attempts, settled.failures);
console.log('');
for (const g of graded) {
  const extra = g.attempts > 1 ? ` (+${g.attempts - 1} more attempts in the run)` : '';
  console.log(`  ${g.ok ? '✓' : '✗'} ${g.name.padEnd(24)} expected ${expectedText(g.expected)}`);
  console.log(`    ${''.padEnd(24)} got      ${g.why}${extra}`);
}
const passed = graded.filter((g) => g.ok).length;
console.log(`\n${passed} of ${graded.length} scenarios got their expected answer.`);

// Live equals replay, on a real charger: the evidence the pipeline stored, replayed in memory, gives
// the attempts and answers the stack served.
const store = createDatabase({ url: databaseUrl, applicationName: 'csp-real-charger', max: 1 });
const { rows } = await store.query<EvidenceRow>(
  `SELECT charger_id, connection_id, seq, received_at, kind, direction, raw, detail
     FROM ingestion.frames WHERE charger_id = $1`,
  [chargerId],
);
await store.close();
// The gateway lets the CSMS choose among the subprotocols the charger offers (ADR 0001).
const opened = rows.filter((r) => r.kind === 'ConnectionOpened');
const protocols = [...new Set(opened.map((r) => String(r.detail['subprotocol'] ?? '?')))].join(', ');
console.log(`Negotiated through the gateway: ${protocols}, over ${opened.length} connection(s).`);
const replayed = await replayEvidence(rows, chargerId, runs);
const ours = <T extends { readonly startedAt: string }>(xs: readonly T[]) =>
  xs.filter((x) => x.startedAt >= first);
const differences = (what: string, live: readonly string[], replay: readonly string[]) => [
  ...live.filter((x) => !replay.includes(x)).map((x) => `live ${what} ${x}`),
  ...replay.filter((x) => !live.includes(x)).map((x) => `replay ${what} ${x}`),
];
const liveAttempts = ours(settled.attempts).map(attemptKey);
const liveAnswers = ours(settled.failures).map(answerKey);
const differ = [
  ...differences('attempt', liveAttempts, ours(replayed.attempts).map(attemptKey)),
  ...differences('answer', liveAnswers, ours(replayed.failures).map(answerKey)),
];
console.log(
  differ.length === 0
    ? `Live equals replay: ${liveAttempts.length} attempts and ${liveAnswers.length} failure answers identical, from ${rows.length} stored records.`
    : `Live differs from replay (${rows.length} stored records):`,
);
for (const d of differ) console.log(`  ✗ ${d}`);

const traceOut = process.env['TRACE_OUT'];
if (traceOut !== undefined && traceOut !== '') {
  const trace: RealChargerTrace = {
    v: 1,
    recordedBy: process.env['TRACE_RECORDED_BY'] ?? 'a local run',
    chargerId,
    runs,
    rows: mirrorOrder(rows),
  };
  writeFileSync(traceOut, `${JSON.stringify(trace, null, 2)}\n`);
  console.log(`Trace written to ${traceOut}.`);
}
process.exit(passed === graded.length && differ.length === 0 ? 0 : 1);
