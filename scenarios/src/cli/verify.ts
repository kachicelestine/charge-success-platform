// Usage: node scenarios/src/cli/verify.ts [scenario=smoke] [--seed=42] [--api=http://localhost:10010]
//        [--db=postgres://csp:csp-dev-only@localhost:10432/csp]
// Verifies a live run (cli/live.ts) in three steps; see src/evidence-replay.ts for why:
//   1. completeness   every CALL each charger sent reached the evidence store, exactly once, gap-free
//   2. equivalence    the evidence replayed through the in-memory domain = what the live API serves,
//                     attempt by attempt, and who failed, failure by failure, with the attribution
//                     report the API gives; and = charger-health's power summaries, session by session;
//                     and, with the webhooks the run published, who pays, finding by finding, with the
//                     payment summary the API gives
//   3. fidelity       live vs the faithful (uncompressed) simulation: reported and explained, not gated
// Exit code 1 when 1 or 2 fails. Env TOKEN_PEPPER: the stack's, to hash tokens as it did. SIMULATED DATA.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { SessionPowerView } from '@csp/charger-health';
import type { AttemptView } from '@csp/charging-sessions';
import { type FailureView, summariseFailures } from '@csp/diagnostics';
import { hmacTokenHasher } from '@csp/ocpp-ingestion';
import type { FindingView, PaymentSummary } from '@csp/payment-assurance';
import { createDatabase } from '@csp/platform';
import { gradePayments } from '../ground-truth/index.ts';
import {
  answerKey,
  attemptKey,
  checkCompleteness,
  createOfflinePipeline,
  DEV_TOKEN_PEPPER,
  deliveryOrder,
  type EvidenceRow,
  type LiveManifest,
  planPayments,
  reportOf,
  runOffline,
  SCENARIOS,
  toFrameRecords,
} from '../index.ts';

const args = process.argv.slice(2);
const flag = (n: string, f: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? f;
const name = args.find((a) => !a.startsWith('--')) ?? 'smoke';
const base = SCENARIOS[name];
if (!base) {
  console.error(`Unknown scenario "${name}"`);
  process.exit(2);
}
const spec = { ...base, seed: Number(flag('seed', String(base.seed))) };
const api = flag('api', process.env['API_URL'] ?? 'http://localhost:10010');
const dbUrl = flag('db', process.env['DATABASE_URL'] ?? 'postgres://csp:csp-dev-only@localhost:10432/csp');
const fromIso = spec.start;
const toIso = new Date(Date.parse(spec.start) + spec.days * 86_400_000).toISOString();
const [from, to] = [fromIso.slice(0, 10), toIso.slice(0, 10)];

const manifestPath = `reports/live/${spec.name}-${spec.seed}.json`;
let manifest: LiveManifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as LiveManifest;
} catch {
  console.error(
    `No live run found (${manifestPath}). Run: node scenarios/src/cli/live.ts ${name} --seed=${spec.seed}`,
  );
  process.exit(2);
}

const get = async <T>(path: string): Promise<T> => {
  const r = await fetch(`${api}${path}`);
  if (!r.ok) throw new Error(`API ${path} answered ${r.status}`);
  return (await r.json()) as T;
};
type Summary = {
  ftcsr: number | null;
  attemptSuccessRate: number | null;
  uptimePct: number | null;
  counts: Record<string, number>;
};

const db = createDatabase({ url: dbUrl, applicationName: 'csp-verify', max: 2 });
const ids = manifest.chargers.map((c) => c.chargerId);
// Diagnostics trails charging-sessions by one topic, power summaries arrive on their own consumer,
// and payment-assurance reads three topics: wait for all of them to stop changing too.
const failuresNow = async () => {
  const { rows } = await db.query<{ n: number; r: number; p: number; v: number }>(
    `SELECT (SELECT count(*)::int FROM diagnostics.failures WHERE charger_id = ANY($1::text[])) AS n,
            (SELECT coalesce(sum(revision), 0)::int FROM diagnostics.failures
              WHERE charger_id = ANY($1::text[])) AS r,
            (SELECT count(*)::int FROM health.session_power WHERE charger_id = ANY($1::text[])) AS p,
            (SELECT coalesce(sum(version), 0)::int FROM payments.station_payments
              WHERE charger_id = ANY($1::text[])) AS v`,
    [ids],
  );
  return `${rows[0]?.n ?? 0}:${rows[0]?.r ?? 0}:${rows[0]?.p ?? 0}:${rows[0]?.v ?? 0}`;
};

// ── wait until the stack has settled: the same answer twice, nothing open ──────
const settleStart = Date.now();
let previous = '';
let live: Summary | null = null;
for (let i = 0; i < 60; i++) {
  try {
    live = await get<Summary>(`/v1/fleet/summary?from=${from}&to=${to}`);
    const now = JSON.stringify(live) + (await failuresNow());
    if (now === previous && live.counts['open'] === 0) break;
    previous = now;
  } catch (e) {
    console.error(`waiting for the API: ${(e as Error).message}`);
  }
  await new Promise((r) => setTimeout(r, 3_000));
}
if (!live) process.exit(1);

const pct = (v: number | null, scale = 100) => (v === null ? 'n/a' : `${(v * scale).toFixed(2)}%`);
const attemptsOf = (s: Summary) =>
  (s.counts['succeeded'] ?? 0) + (s.counts['failed'] ?? 0) + (s.counts['open'] ?? 0);
console.log(
  `\nScenario "${spec.name}" · seed ${spec.seed} · ${manifest.chargers.length} chargers · SIMULATED DATA`,
);

// ── 1. completeness ────────────────────────────────────────────────────────────
const { rows } = await db.query<EvidenceRow>(
  `SELECT charger_id, connection_id, seq, received_at, kind, direction, raw, detail
     FROM ingestion.frames WHERE charger_id = ANY($1::text[])`,
  [ids],
);
const problems = checkCompleteness(rows, manifest);
const sent = manifest.chargers.reduce((n, c) => n + c.callsSent, 0);
console.log(`\n1. Completeness (driver → gateway → WAL → Kafka → evidence store)`);
console.log(
  `   ${sent} CALLs sent · ${rows.length} records stored · ${problems.length === 0 ? 'complete, gap-free, no duplicates' : 'INCOMPLETE'}`,
);
for (const p of problems) console.log(`   ✗ ${p}`);

// ── 2. equivalence ─────────────────────────────────────────────────────────────
// Tokens hashed as the stack hashed them, and the webhooks the run published, each where it was sent
// among its charger's frames: a replayed hold then matches its attempt as it did live.
const hasher = hmacTokenHasher(process.env['TOKEN_PEPPER'] || DEV_TOKEN_PEPPER);
const replay = createOfflinePipeline({ hashToken: hasher.hash });
for (const step of deliveryOrder(toFrameRecords(rows), manifest))
  'frames' in step ? await replay.push(step.frames) : await replay.pushPayments(step.payments);
const webhooksSent = manifest.chargers.reduce((n, c) => n + (c.webhooks?.length ?? 0), 0);
const expected = await reportOf(replay, spec, { frames: rows.length, intents: 0 });
const mismatches: string[] = [];
for (const id of ids) {
  const fromApi = await get<{ attempts: AttemptView[] }>(
    `/v1/chargers/${encodeURIComponent(id)}/attempts?from=${from}&to=${to}&limit=500`,
  );
  const fromReplay = await replay.queries.charging.attempts({
    from: fromIso,
    to: toIso,
    chargerId: id,
    limit: 500,
  });
  const a = new Set(fromApi.attempts.map(attemptKey));
  const b = new Set(fromReplay.map(attemptKey));
  for (const x of b) if (!a.has(x)) mismatches.push(`${id}: replay has ${x}`);
  for (const x of a) if (!b.has(x)) mismatches.push(`${id}: live has ${x}`);
}
const rowsEq: [string, string, string][] = [
  ['Reported uptime (NEVI)', pct(expected.reportedUptimePct, 1), pct(live.uptimePct, 1)],
  ['FTCSR', pct(expected.ftcsr), pct(live.ftcsr)],
  ['Attempt success', pct(expected.attemptSuccessRate), pct(live.attemptSuccessRate)],
  ['Attempts', String(expected.attempts), String(attemptsOf(live))],
];
console.log(`\n2. Equivalence (evidence replayed in memory = live API)`);
console.log(`   ${'Metric'.padEnd(24)}${'Replay (in-memory)'.padEnd(21)}Live (Kafka → Postgres)`);
for (const [m, e, l] of rowsEq)
  console.log(`   ${m.padEnd(24)}${e.padEnd(21)}${l}${e === l ? '' : '   ✗ differs'}`);
console.log(
  `   attempt-by-attempt: ${mismatches.length === 0 ? `${expected.attempts} identical` : `${mismatches.length} differ`}`,
);
for (const m of mismatches.slice(0, 10)) console.log(`   ✗ ${m}`);

// Who failed, as the API serves it: the answer a consumer acts on must match. Neither side is flushed, so both hold back
// the attempts whose window the last charger event didn't close. Revision and evidence can
// legitimately differ when a late fact arrives on a different side of an attempt in the two runs:
// they are reported, not gated (docs/specs/fault-attribution.md §4).
const DAY_MS = 86_400_000;
const [wideFrom, wideTo] = [
  new Date(Date.parse(fromIso) - DAY_MS).toISOString(),
  new Date(Date.parse(toIso) + DAY_MS).toISOString(),
];
const idSet = new Set(ids);
const replayFailures = (
  await replay.queries.diagnosis.failures({ from: wideFrom, to: wideTo, limit: 10_000_000 })
).filter((f) => idSet.has(f.chargerId));
// Paired by attempt, so each difference reads as one line: what the replay answered, what live did.
const brief = (f: FailureView | undefined) =>
  f === undefined ? 'no failure' : [f.domain, f.unknownReason ?? f.mrecCode ?? '-', f.rule].join(' · ');
const history = (f: FailureView) => JSON.stringify([f.revision, f.evidence]);
const replayById = new Map(replayFailures.map((f) => [f.attemptId, f]));
const replayHistory = new Map(replayFailures.map((f) => [f.attemptId, history(f)]));
// The API takes whole UTC days: ask for every day the wide range touches, then keep the range.
const failuresPage = 1000;
const failureDays = `from=${wideFrom.slice(0, 10)}&to=${new Date(Date.parse(wideTo) + DAY_MS).toISOString().slice(0, 10)}`;
const inWide = (f: FailureView) => f.startedAt >= wideFrom && f.startedAt < wideTo;
const compareFailures = async () => {
  const liveViews: FailureView[] = [];
  for (const id of ids) {
    const { failures } = await get<{ failures: FailureView[] }>(
      `/v1/failures?${failureDays}&chargerId=${encodeURIComponent(id)}&limit=${failuresPage}`,
    );
    if (failures.length === failuresPage)
      throw new Error(`${id} has ${failuresPage}+ failures: page through them`);
    liveViews.push(...failures.filter(inWide));
  }
  const liveById = new Map(liveViews.map((f) => [f.attemptId, f]));
  const differ: string[] = [];
  for (const id of new Set([...replayById.keys(), ...liveById.keys()])) {
    const r = replayById.get(id);
    const l = liveById.get(id);
    if (r === undefined || l === undefined || answerKey(r) !== answerKey(l))
      differ.push(`${id}: replay ${brief(r)} | live ${brief(l)}`);
  }
  differ.sort();
  const historyDiffers = liveViews.filter((f) => {
    const h = replayHistory.get(f.attemptId);
    return h !== undefined && h !== history(f);
  }).length;
  return { failureMismatches: differ, historyDiffers, liveFailures: liveViews };
};
// Power summaries, session by session: one stream (charger-events.v1) decides them, so every field
// must match, evidence included.
type SessionPowerRow = {
  charger_id: string;
  source_seq: number;
  transaction_ref: string;
  evse_id: number | null;
  started_at: string | null;
  ended_at: string;
  supply: string;
  lowest_offered_w: number | null;
  mean_offered_w: number | null;
  mean_drawn_w: number | null;
  reference_w: number | null;
  chain: number;
  evidence: number[];
  policy_version: string;
};
const powerOf = (v: Omit<SessionPowerView, 'chargerId'> & { chargerId: string }) =>
  JSON.stringify([
    v.transactionRef,
    v.evseId,
    v.startedAt,
    v.endedAt,
    v.supply,
    v.lowestOfferedW,
    v.meanOfferedW,
    v.meanDrawnW,
    v.referenceW,
    v.chain,
    v.evidence,
    v.policyVersion,
  ]);
const replayPower = (
  await replay.queries.power.sessions({ from: wideFrom, to: wideTo, limit: 10_000_000 })
).filter((v) => idSet.has(v.chargerId));
const replayPowerByKey = new Map(replayPower.map((v) => [`${v.chargerId}#${v.sourceSeq}`, powerOf(v)]));
const comparePower = async () => {
  const { rows } = await db.query<SessionPowerRow>(
    `SELECT * FROM health.session_power WHERE charger_id = ANY($1::text[])
       AND ended_at >= $2::timestamptz AND ended_at < $3::timestamptz`,
    [ids, wideFrom, wideTo],
  );
  const live = new Map(
    rows.map((r) => [
      `${r.charger_id}#${r.source_seq}`,
      powerOf({
        chargerId: r.charger_id,
        transactionRef: r.transaction_ref,
        evseId: r.evse_id,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        supply: r.supply as SessionPowerView['supply'],
        lowestOfferedW: r.lowest_offered_w,
        meanOfferedW: r.mean_offered_w,
        meanDrawnW: r.mean_drawn_w,
        referenceW: r.reference_w,
        chain: r.chain,
        evidence: r.evidence,
        sourceSeq: r.source_seq,
        policyVersion: r.policy_version,
      }),
    ]),
  );
  const differ: string[] = [];
  for (const key of new Set([...replayPowerByKey.keys(), ...live.keys()]))
    if (replayPowerByKey.get(key) !== live.get(key))
      differ.push(`${key}: replay ${replayPowerByKey.get(key) ?? 'none'} | live ${live.get(key) ?? 'none'}`);
  return differ.sort();
};

// The attribution report. The fleet endpoint counts every charger in the store, so it is checked
// only when the store holds this run's chargers and no others. It is compared with the replay, which
// doesn't move, rather than with a second live read that a late diagnosis could put out of step.
type Attribution = ReturnType<typeof summariseFailures>;
const inRun = (f: FailureView) => f.startedAt >= fromIso && f.startedAt < toIso;
const expectedReport = summariseFailures(replayFailures.filter(inRun));
const fleet = await get<{ chargers: { chargerId: string }[] }>(`/v1/chargers?from=${from}&to=${to}`);
const onlyThisRun =
  fleet.chargers.length === ids.length && fleet.chargers.every((c) => idSet.has(c.chargerId));
// The NEVI report (compliance, ADR 0023): the live API's against the same pack over the replay's
// outage segments and failure cases, every field, under the same condition as the report above.
const neviPath = `/v1/compliance/nevi?from=${from}&to=${to}`;
const expectedNevi = await (async () => {
  const r = await replay.queries.nevi.uptime({ fromDay: from, toDay: to });
  if (!r.ok) throw new Error(`the replay's NEVI report was refused: ${r.error.kind}`);
  const { fromDay, toDay, ...report } = r.value;
  return {
    simulated: true,
    from: fromDay,
    to: toDay,
    ...report,
    exclusions: report.exclusions.map((e) => ({
      ...e,
      from: new Date(e.from).toISOString(),
      to: new Date(e.to).toISOString(),
    })),
  };
})();
type Nevi = typeof expectedNevi;
/**
 * A report without each failure's revision and evidence: like the failure cases above, the answers
 * must match, while a diagnosis history that differs (a revision more on one side) is reported, not
 * failed.
 */
const answersOf = (n: Nevi) => ({
  ...n,
  exclusions: n.exclusions.map((e) => ({
    ...e,
    failures: e.failures.map(({ revision: _revision, evidence: _evidence, ...f }) => f),
  })),
});
/** Set when the live report covers a charger outside this run, which /v1/chargers doesn't list. */
let neviOtherChargers = false;
/** The live NEVI report when it differs from the replay's; null when it matches or isn't checked. */
const compareNevi = async (): Promise<Nevi | null> => {
  if (!onlyThisRun) return null;
  const live = await get<Nevi>(neviPath);
  // charger-health keeps ports for a charger that never had an attempt, which /v1/chargers omits.
  neviOtherChargers = live.ports.some((p) => !idSet.has(p.chargerId));
  if (neviOtherChargers) return null;
  return isDeepStrictEqual(answersOf(live), answersOf(expectedNevi)) ? null : live;
};
/** The fleet's report when it differs from the replay's; null when it matches or isn't checked. */
const compareReport = async (): Promise<Attribution | null> => {
  if (!onlyThisRun) return null;
  const { failures, byDomain, unknownShare, byRule } = await get<Attribution>(
    `/v1/fleet/attribution?from=${from}&to=${to}`,
  );
  const report = { failures, byDomain, unknownShare, byRule };
  return isDeepStrictEqual(report, expectedReport) ? null : report;
};

// Who pays, finding by finding. The live stack ticks a station that has gone quiet, so its holds fall
// due without another event; the replay is ticked to each live station's clock before comparing, so
// both have checked the same holds. As with who failed, a revision or evidence that differs (a late
// fact on the other side of a check) is reported, not gated, and a withdrawn finding counts as none.
const paymentAnswer = (f: FindingView) =>
  JSON.stringify([
    f.findingId,
    f.kind,
    f.status,
    f.currency,
    f.hold,
    f.recommendation,
    f.attempt,
    f.placedAt,
    f.deadline,
    f.policyVersion,
  ]);
const paymentHistory = (f: FindingView) => JSON.stringify([f.revision, f.evidence]);
const paymentBrief = (f: FindingView | undefined) =>
  f === undefined
    ? 'no finding'
    : `${f.kind} ${f.status} refund ${f.recommendation.refundMinor} release ${f.recommendation.releaseMinor} (${f.attempt.matchedBy})`;
const standing = (fs: readonly FindingView[]) => fs.filter((f) => f.status !== 'Withdrawn');
type Uncounted = { late: number; refused: number };
const comparePayments = async () => {
  const { rows: clocks } = await db.query<{ charger_id: string; clock: Date }>(
    `SELECT charger_id, clock FROM payments.station_payments
      WHERE charger_id = ANY($1::text[]) AND clock IS NOT NULL`,
    [ids],
  );
  for (const c of clocks) await replay.tickPayments(c.charger_id, new Date(c.clock).toISOString());
  const { rows: counted } = await db.query<Uncounted>(
    `SELECT coalesce(sum((state->>'lateFacts')::int), 0)::int AS late,
            coalesce(sum((state->>'refusedFacts')::int), 0)::int AS refused
       FROM payments.station_payments WHERE charger_id = ANY($1::text[])`,
    [ids],
  );
  const replayFindings = standing(
    await replay.queries.payments.findings({ from: wideFrom, to: wideTo, limit: 10_000_000 }),
  ).filter((f) => idSet.has(f.chargerId));
  const liveFindings: FindingView[] = [];
  for (const id of ids) {
    const { findings } = await get<{ findings: FindingView[] }>(
      `/v1/payments/findings?${failureDays}&chargerId=${encodeURIComponent(id)}&limit=${failuresPage}`,
    );
    if (findings.length === failuresPage) throw new Error(`${id} has ${failuresPage}+ payment findings`);
    liveFindings.push(...standing(findings));
  }
  const replayById = new Map(replayFindings.map((f) => [f.findingId, f]));
  const liveById = new Map(liveFindings.map((f) => [f.findingId, f]));
  const differ: string[] = [];
  for (const id of new Set([...replayById.keys(), ...liveById.keys()])) {
    const r = replayById.get(id);
    const l = liveById.get(id);
    if (r === undefined || l === undefined || paymentAnswer(r) !== paymentAnswer(l))
      differ.push(`${id}: replay ${paymentBrief(r)} | live ${paymentBrief(l)}`);
  }
  // What differs in a finding whose answer matches: its revision, its payment events or its attempt's
  // charger events. Printed so a live run says why, not only how many.
  const historyDiffers: string[] = [];
  for (const l of liveFindings) {
    const r = replayById.get(l.findingId);
    if (r === undefined || paymentHistory(r) === paymentHistory(l)) continue;
    historyDiffers.push(
      `${l.findingId} (${l.kind}): revision replay ${r.revision} · live ${l.revision}; payment events ${isDeepStrictEqual(r.evidence.paymentEventIds, l.evidence.paymentEventIds) ? 'same' : 'differ'}; charger events ${isDeepStrictEqual(r.evidence.chargerEventSeqs, l.evidence.chargerEventSeqs) ? 'same' : 'differ'}`,
    );
  }
  const replayStations = [...replay.stores.payments.payments.values()].filter((st) =>
    idSet.has(st.chargerId),
  );
  return {
    paymentMismatches: differ.sort(),
    paymentHistoryDiffers: historyDiffers.sort(),
    liveFindings,
    replayFindings,
    uncounted: {
      live: counted[0] ?? { late: 0, refused: 0 },
      replay: {
        late: replayStations.reduce((n, st) => n + st.lateFacts, 0),
        refused: replayStations.reduce((n, st) => n + st.refusedFacts, 0),
      },
    },
  };
};
let paymentOtherStations = false;
/** The live payment summary when it differs from the replay's; null when it matches or isn't checked. */
const comparePaymentSummary = async (): Promise<PaymentSummary | null> => {
  if (!onlyThisRun) return null;
  // The summary counts every station's findings, and a station with card holds but no attempt is
  // not on /v1/chargers: it is checked only when no other station has a finding in the API's range.
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM payments.findings
      WHERE placed_at >= $1::timestamptz AND placed_at < $2::timestamptz
        AND NOT (charger_id = ANY($3::text[]))`,
    [`${from}T00:00:00.000Z`, `${to}T00:00:00.000Z`, ids],
  );
  paymentOtherStations = (rows[0]?.n ?? 0) > 0;
  if (paymentOtherStations) return null;
  const expected = await replay.queries.payments.summary({ from: fromIso, to: toIso });
  const { findings, open, resolved, byKind, atIssue } = await get<PaymentSummary>(
    `/v1/payments/summary?from=${from}&to=${to}`,
  );
  const live = { findings, open, resolved, byKind, atIssue };
  return isDeepStrictEqual(live, expected) ? null : live;
};

// An unchanged projection is not proof that diagnostics has caught up: it can sit still while its
// consumer works through the backlog. A difference is retried until it clears or the settling
// period (three minutes from the start of the wait, and at least 30 s more) runs out.
const failuresDeadline = Math.max(settleStart + 180_000, Date.now() + 30_000);
const compareStart = Date.now();
let { failureMismatches, historyDiffers, liveFailures } = await compareFailures();
let powerMismatches = await comparePower();
let reportMismatch = await compareReport();
let neviMismatch = await compareNevi();
let { paymentMismatches, paymentHistoryDiffers, liveFindings, replayFindings, uncounted } =
  await comparePayments();
let paymentSummaryMismatch = await comparePaymentSummary();
const paymentsSettled = () =>
  paymentMismatches.length === 0 && paymentSummaryMismatch === null && uncounted.live.late === 0;
while (
  (failureMismatches.length > 0 ||
    powerMismatches.length > 0 ||
    reportMismatch !== null ||
    neviMismatch !== null ||
    !paymentsSettled()) &&
  Date.now() < failuresDeadline
) {
  await new Promise((r) => setTimeout(r, 3_000));
  ({ failureMismatches, historyDiffers, liveFailures } = await compareFailures());
  powerMismatches = await comparePower();
  reportMismatch = await compareReport();
  neviMismatch = await compareNevi();
  ({ paymentMismatches, paymentHistoryDiffers, liveFindings, replayFindings, uncounted } =
    await comparePayments());
  paymentSummaryMismatch = await comparePaymentSummary();
}
await db.close();
const waited = Math.round((Date.now() - compareStart) / 1000);
if (waited >= 3)
  console.log(
    failureMismatches.length === 0 &&
      powerMismatches.length === 0 &&
      reportMismatch === null &&
      neviMismatch === null &&
      paymentsSettled()
      ? `   (diagnostics, power summaries and payment findings caught up after ${waited} s more)`
      : `   (still different after ${waited} s of retries)`,
  );
const byLive = new Map<string, number>();
for (const m of failureMismatches) {
  const live = m.slice(m.indexOf('| live ') + 7);
  byLive.set(live, (byLive.get(live) ?? 0) + 1);
}
console.log(
  `   failure-by-failure (who failed): ${failureMismatches.length === 0 ? `${replayFailures.length} identical` : `${failureMismatches.length} differ`}${historyDiffers > 0 ? `; ${historyDiffers} with a different revision or evidence (reported, not gated)` : ''}`,
);
for (const m of failureMismatches.slice(0, 10)) console.log(`   ✗ ${m}`);
if (failureMismatches.length > 10)
  for (const [live, n] of [...byLive].sort((a, b) => b[1] - a[1]))
    console.log(`     ${n} answered live as ${live}`);
const DOMAIN_ORDER = ['Vehicle', 'Charger', 'Power', 'Service', 'Unknown'] as const;
const reportLine = (a: Attribution) => {
  const domains = DOMAIN_ORDER.map((d) => `${d} ${a.byDomain[d]}`).join(' · ');
  return `${a.failures} failures · ${domains} (${pct(a.unknownShare)} Unknown)`;
};
const listed = summariseFailures(liveFailures.filter(inRun));
const meta = await get<{ policies: Record<string, string> }>('/v1/meta');
const reportDiffers = reportMismatch !== null;
console.log(
  `   attribution report (${meta.policies['attribution'] ?? 'policy not reported'}): ${reportLine(listed)}`,
);
if (!onlyThisRun)
  console.log("   (the fleet's attribution report is not checked: the store holds other chargers too)");
else if (reportMismatch !== null)
  console.log(
    `   ✗ the fleet's attribution report differs from the replay's: ${reportLine(reportMismatch)}; replay ${reportLine(expectedReport)}`,
  );
else console.log("   the fleet's attribution report (GET /v1/fleet/attribution) matches the replay's");
const supplies = new Map<string, number>();
for (const v of replayPower) supplies.set(v.supply, (supplies.get(v.supply) ?? 0) + 1);
const supplyText = [...supplies]
  .sort()
  .map(([k, v]) => `${v} ${k}`)
  .join(', ');
console.log(
  `   session power (charger-health): ${powerMismatches.length === 0 ? `${replayPower.length} identical` : `${powerMismatches.length} differ`}${replayPower.length > 0 ? ` (${supplyText})` : ''}`,
);
for (const m of powerMismatches.slice(0, 10)) console.log(`   ✗ ${m}`);
const neviLine = (n: Nevi) => {
  const f = n.fleet;
  const p = (x: number | null) => (x === null ? 'n/a' : `${x.toFixed(3)}%`);
  return `uptime ${p(f.uptimePct)}, ${p(f.uptimeWithExclusionsPct)} with ${n.exclusions.length} exclusions (${Math.round(f.excludedMs / 60_000)} min)`;
};
if (!onlyThisRun || neviOtherChargers)
  console.log('   (the NEVI report is not checked: the store holds other chargers too)');
else if (neviMismatch !== null)
  console.log(
    `   ✗ NEVI report (${expectedNevi.pack}) differs: live ${neviLine(neviMismatch)}; replay ${neviLine(expectedNevi)}`,
  );
else
  console.log(
    `   NEVI report (${expectedNevi.pack}, GET /v1/compliance/nevi) matches the replay's: ${neviLine(expectedNevi)}`,
  );
const amount = (minor: number, currency: string) => `${(minor / 100).toFixed(2)} ${currency}`;
const moneyLine = (sm: PaymentSummary) =>
  `${sm.open} open, ${sm.resolved} resolved${sm.atIssue.map((m) => `; refund ${amount(m.refundMinor, m.currency)}, release ${amount(m.releaseMinor, m.currency)}`).join('')}`;
const paymentsChecked = webhooksSent > 0;
if (paymentsChecked) {
  console.log(
    `   payment findings (who pays, ${meta.policies['payments'] ?? 'policy not reported'}): ${paymentMismatches.length === 0 ? `${replayFindings.length} identical` : `${paymentMismatches.length} differ`} from ${webhooksSent} webhooks${paymentHistoryDiffers.length > 0 ? `; ${paymentHistoryDiffers.length} with a different revision or evidence (reported, not gated)` : ''}`,
  );
  for (const h of paymentHistoryDiffers.slice(0, 5)) console.log(`     · ${h}`);
  for (const m of paymentMismatches.slice(0, 10)) console.log(`   ✗ ${m}`);
  console.log(
    `   payment facts too late to count or refused, live / replay: ${uncounted.live.late + uncounted.live.refused} / ${uncounted.replay.late + uncounted.replay.refused}${uncounted.live.late + uncounted.replay.late > 0 ? '   ✗ must be 0' : ''}`,
  );
  if (!onlyThisRun || paymentOtherStations)
    console.log('   (the payment summary is not checked: the store holds other chargers too)');
  else if (paymentSummaryMismatch !== null)
    console.log(
      `   ✗ the payment summary differs from the replay's: live ${moneyLine(paymentSummaryMismatch)}; replay ${moneyLine(await replay.queries.payments.summary({ from: fromIso, to: toIso }))}`,
    );
  else
    console.log(
      `   the payment summary (GET /v1/payments/summary) matches the replay's: ${moneyLine(await replay.queries.payments.summary({ from: fromIso, to: toIso }))}`,
    );
}
const equivalent =
  mismatches.length === 0 &&
  failureMismatches.length === 0 &&
  !reportDiffers &&
  neviMismatch === null &&
  powerMismatches.length === 0 &&
  (!paymentsChecked ||
    (paymentMismatches.length === 0 &&
      paymentSummaryMismatch === null &&
      uncounted.live.late === 0 &&
      uncounted.replay.late === 0)) &&
  rowsEq.every(([, e, l]) => e === l);

// ── 3. fidelity to the uncompressed simulation (informational) ─────────────────
const faithful = await runOffline(spec);
const rowsFid: [string, string, string][] = [
  ['Reported uptime (NEVI)', pct(faithful.reportedUptimePct, 1), pct(live.uptimePct, 1)],
  ['FTCSR', pct(faithful.ftcsr), pct(live.ftcsr)],
  ['Attempt success', pct(faithful.attemptSuccessRate), pct(live.attemptSuccessRate)],
  ['Attempts', String(faithful.attempts), String(attemptsOf(live))],
];
console.log(`\n3. Fidelity (faithful simulation vs compressed live run): informational`);
console.log(`   ${'Metric'.padEnd(24)}${'Simulation'.padEnd(21)}Live`);
for (const [m, f, l] of rowsFid) console.log(`   ${m.padEnd(24)}${f.padEnd(21)}${l}`);
if (rowsFid.some(([, f, l]) => f !== l)) {
  console.log(
    '   Differences come from replaying days in seconds: messages without a charger timestamp (Authorize, in\n' +
      '   OCPP 1.6 and 2.0.1) are dated by the receive clock, which did not advance with simulated time.\n' +
      '   See docs/specs/metric-ftcsr.md §9.',
  );
}

if (paymentsChecked) {
  const ledger = [...(await planPayments(spec, hasher.hash)).values()].flatMap((p) => p.ledger);
  const inRunFindings = liveFindings.filter((f) => f.placedAt >= fromIso && f.placedAt < toIso);
  const g = gradePayments(ledger, inRunFindings);
  const injected = Object.values(g.byFault).reduce((n, f) => n + f.injected, 0);
  const found = Object.values(g.byFault).reduce((n, f) => n + f.found, 0);
  console.log(
    `   Who pays, live, against the simulated provider's ledger: ${found} of ${injected} faults found; ${g.falseFindings} of ${g.settledRight} holds settled right flagged; ${g.strangers} findings on unknown references`,
  );
}

const ok = problems.length === 0 && equivalent;
console.log(ok ? '\n✔ Live run verified: complete and equivalent.' : '\n✗ Live run NOT verified.');
process.exit(ok ? 0 : 1);
