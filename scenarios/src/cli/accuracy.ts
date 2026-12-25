// Usage: node scenarios/src/cli/accuracy.ts [scenario=mixed-faults] [--seed=N] [--policy=attribution/v1]
// Runs a scenario offline and grades the pipeline against the simulator's per-intent manifest and
// the hidden fault labels: its attempts, then who it says failed. This CLI is the verifier: it may
// read ground-truth/, and nothing it reads is ever given to the pipeline. Exits 1 if any attempt is
// wrong, missing or extra, if a failed attempt has no diagnosis, if charger-health finds a draining
// battery at a charger that has none, if a pattern answer names the wrong domain, if the NEVI pack
// excludes an outage that didn't begin during a fault of the side its category names, if a card
// payment the simulated provider got wrong isn't found, or one it got right is flagged, or, on
// mixed-faults, if attribution misses a target of design doc 0002 §7. The targets were set for
// mixed-faults alone; other scenarios report them without failing on them. --policy runs an older
// attribution policy, to measure the "before" of a change.
import { COUNTED_REASONS } from '@csp/compliance';
import {
  ATTRIBUTION_POLICY_V1,
  ATTRIBUTION_POLICY_V2,
  type AttributionPolicy,
  DEFAULT_ATTRIBUTION_POLICY,
} from '@csp/diagnostics';
import {
  ATTRIBUTION_TARGETS,
  checkAttempts,
  type FaultDomain,
  gradeAttribution,
  gradeNevi,
  gradePayments,
  gradePowerSignals,
  PAYMENT_LABELS,
  summariseTruth,
} from '../ground-truth/index.ts';
import { PROVIDER_FAULTS, planFleet, playOffline, SCENARIOS } from '../index.ts';

const DAY = 86_400_000;
const POLICIES: Readonly<Record<string, AttributionPolicy>> = {
  [ATTRIBUTION_POLICY_V1.version]: ATTRIBUTION_POLICY_V1,
  [ATTRIBUTION_POLICY_V2.version]: ATTRIBUTION_POLICY_V2,
};
const args = process.argv.slice(2);
const seedFlag = args.find((a) => a.startsWith('--seed='));
const policyFlag = args.find((a) => a.startsWith('--policy='));
const [name = 'mixed-faults'] = args.filter((a) => a !== seedFlag && a !== policyFlag);
const base = SCENARIOS[name];
if (!base) {
  console.error(`Unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(2);
}
const seedArg = seedFlag?.slice('--seed='.length);
if (seedArg !== undefined && !/^\d+$/.test(seedArg)) {
  console.error(`Invalid seed "${seedArg}". Use a whole number, e.g. --seed=42.`);
  process.exit(2);
}
const policy = POLICIES[policyFlag?.slice('--policy='.length) ?? DEFAULT_ATTRIBUTION_POLICY.version];
if (!policy) {
  console.error(`Unknown policy "${policyFlag}". Known: ${Object.keys(POLICIES).join(', ')}`);
  process.exit(2);
}
const spec = { ...base, seed: seedArg === undefined ? base.seed : Number(seedArg) };
const started = performance.now();
const { pipeline, manifest, ledger, webhooks } = await playOffline(spec, { policy });
const to = new Date(Date.parse(spec.start) + spec.days * DAY).toISOString();
const observed = await pipeline.queries.charging.attempts({ from: spec.start, to, limit: 10_000_000 });
const { accuracy: a, truth } = checkAttempts(manifest, observed);
const t = summariseTruth(truth);
const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${((n / d) * 100).toFixed(1)}%`);
const row = (label: string, value: string) => console.log(`  ${label.padEnd(50, '.')} ${value}`);

console.log(
  `\nScenario "${spec.name}" · seed ${spec.seed} · ${spec.chargers} simulated chargers · SIMULATED DATA`,
);
console.log('─'.repeat(72));
console.log("Attempt inference, graded against the simulator's per-intent manifest");
row('Behaviours played ', String(a.behaviors));
row('Attempts expected / counted by the pipeline ', `${a.expected} / ${a.observed}`);
row('Matched: status, failure reason, first flag ', `${a.matched} (${pct(a.matched, a.expected)})`);
if (a.retryBias > 0) row('... new drivers counted as retries (spec §5 bias) ', String(a.retryBias));
if (a.retryUnsure > 0) row('... new drivers either flag fits (window edge) ', String(a.retryUnsure));
row('Wrong / missing / unexpected ', `${a.wrong} / ${a.missing} / ${a.unexpected}`);
for (const m of a.mismatches.slice(0, 5))
  console.log(
    `    ${m.behavior} on ${m.chargerId} EVSE ${m.evseId} at ${m.from}: expected ${JSON.stringify(m.expected)}, got ${JSON.stringify(m.observed)}`,
  );
console.log('\nFailed attempts by true domain (labels the pipeline never sees)');
console.log(
  `  ${'Domain'.padEnd(10)}${'Failed'.padStart(8)}${'Evidence decides'.padStart(19)}${'Only Unknown is right'.padStart(24)}`,
);
for (const d of ['Vehicle', 'Charger', 'Power', 'Service'] as FaultDomain[]) {
  const { total, decidable } = t.byDomain[d];
  console.log(
    `  ${d.padEnd(10)}${String(total).padStart(8)}${String(decidable).padStart(19)}${String(total - decidable).padStart(24)}`,
  );
}
row(
  'Unknown floor: share only Unknown answers right ',
  t.unknownFloor === null ? 'n/a' : `${(t.unknownFloor * 100).toFixed(1)}% of ${t.failedAttempts} failed`,
);
const targetsApply = spec.name === 'mixed-faults';
const failures = await pipeline.queries.diagnosis.failures({ from: spec.start, to, limit: 10_000_000 });
const g = gradeAttribution(truth, failures);
const share = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const answers = ['Vehicle', 'Charger', 'Power', 'Service', 'Unknown', 'Missing'] as const;
console.log(
  `\nWho failed: diagnostics (${policy.version}) graded against the hidden labels (rows: truth, columns: answer)`,
);
console.log(
  `  ${'Truth'.padEnd(10)}${answers.map((x) => x.padStart(9)).join('')}${'Precision'.padStart(11)}${'Recall'.padStart(8)}`,
);
for (const d of ['Vehicle', 'Charger', 'Power', 'Service'] as FaultDomain[]) {
  const m = g.matrix[d];
  const dg = g.byDomain[d];
  console.log(
    `  ${d.padEnd(10)}${answers.map((x) => String(m[x]).padStart(9)).join('')}${share(dg.precision).padStart(11)}${share(dg.recall).padStart(8)}`,
  );
}
row(
  'Right answer (the true domain, or Unknown for twins) ',
  `${g.rightAnswer} of ${g.failed} (${pct(g.rightAnswer, g.failed)})`,
);
row(`Answered Unknown (target at most ${share(ATTRIBUTION_TARGETS.unknownShare)}) `, share(g.unknownShare));
row(
  `Power blamed on the charger (target at most ${share(ATTRIBUTION_TARGETS.powerAsCharger)}) `,
  share(g.powerAsCharger),
);
row(
  'Inferred across sessions (confidence pattern): right ',
  `${g.pattern.correct} of ${g.pattern.answered}${g.pattern.answered > g.pattern.correct ? ' (must be all)' : ''}`,
);
row('Diagnoses for attempts not expected to fail ', String(g.extra));
row('Reclassified by a late fact (revision > 1) ', String(failures.filter((f) => f.revision > 1).length));
console.log(
  `  Targets (precision ≥ ${share(ATTRIBUTION_TARGETS.precision)}, recall ≥ ${share(ATTRIBUTION_TARGETS.recall)} per domain): ${g.meetsTargets ? 'met' : `missed: ${g.misses.join('; ')}`}`,
);
if (!targetsApply)
  console.log('  Reported, not enforced: the targets are set for mixed-faults (design doc 0002 §7).');
console.log(
  '  The simulator and the attribution policy share an evidence vocabulary, so this checks consistency, not',
);
console.log('  real-world accuracy; twins, where only Unknown is right, are the honest part of the test.');

const batteries = new Set(
  planFleet(spec)
    .filter((x) => x.battery)
    .map((x) => x.chargerId),
);
const sessions = await pipeline.queries.power.sessions({ from: spec.start, to, limit: 10_000_000 });
const pg = gradePowerSignals(manifest, batteries, sessions);
const verdicts = ['Full', 'Limited', 'Depleting', 'Exhausted', 'Unknown'] as const;
console.log("\nPower signals: charger-health's session verdicts against the simulation (power-signals spec)");
console.log(`  ${'Site'.padEnd(26)}${verdicts.map((v) => v.padStart(10)).join('')}${'Offered'.padStart(10)}`);
for (const [label, t, r] of [
  [`On-site battery (${batteries.size} chargers)`, pg.battery, pg.ratio.battery],
  [`Grid only (${spec.chargers - batteries.size} chargers)`, pg.grid, pg.ratio.grid],
] as const)
  console.log(
    `  ${label.padEnd(26)}${verdicts.map((v) => String(t[v]).padStart(10)).join('')}${share(r).padStart(10)}`,
  );
row('Drivers a drained battery turned away ', String(pg.turnedAway));
row(
  '... whose session charger-health judged Exhausted ',
  `${pg.turnedAwayExhausted} (${pct(pg.turnedAwayExhausted, pg.turnedAway)})${
    pg.turnedAway > pg.turnedAwayExhausted
      ? `; the rest: ${verdicts
          .filter((v) => pg.turnedAwayOther[v] > 0)
          .map((v) => `${pg.turnedAwayOther[v]} ${v}`)
          .join(', ')}`
      : ''
  }`,
);
row('Depleting or Exhausted with no battery (must be 0) ', String(pg.falsePatterns));

const nevi = await pipeline.queries.nevi.uptime({ fromDay: spec.start.slice(0, 10), toDay: to.slice(0, 10) });
if (!nevi.ok) {
  console.error(`NEVI report refused: the range holds more than ${nevi.error.limit} failed attempts`);
  process.exit(1);
}
const segments = await pipeline.queries.health.outages({ from: spec.start, to });
const ng = gradeNevi(manifest, segments, nevi.value.exclusions);
const nf = nevi.value.fleet;
const uptime = (v: number | null) => (v === null ? 'n/a' : `${v.toFixed(4)}%`);
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;
console.log(`\nNEVI uptime (${nevi.value.pack}): exclusions graded against the simulator's fault record`);
row('Ports / outage segments ', `${nf.ports} / ${segments.length}`);
row('Uptime → with evidenced exclusions ', `${uptime(nf.uptimePct)} → ${uptime(nf.uptimeWithExclusionsPct)}`);
row(
  'Exclusions: count, excluded of all outage ',
  `${ng.exclusions}, ${minutes(ng.excludedMs)} of ${minutes(nf.outageMs)}`,
);
row(
  '... by category ',
  `utility interruption ${minutes(nf.excludedMsByCategory.UtilityInterruption)}, vehicle fault ${minutes(nf.excludedMsByCategory.VehicleFault)}`,
);
row('Excluded without a fault of that side (must be 0) ', String(ng.wrong));
row('Outages a Power or Vehicle fault began: excluded ', `${ng.evidencableExcluded} of ${ng.evidencable}`);
const counted = COUNTED_REASONS.filter((r) => nevi.value.counted[r] > 0);
row(
  'Counted, by reason ',
  counted.length === 0 ? 'none' : counted.map((r) => `${r} ${nevi.value.counted[r]}`).join(', '),
);
let paymentsRight = true;
if (spec.payments) {
  // Holds are bucketed by when they were placed; the last ones settle after the run ends.
  const range = { from: spec.start, to: new Date(Date.parse(to) + DAY).toISOString() };
  const findings = await pipeline.queries.payments.findings({ ...range, limit: 10_000_000 });
  const summary = await pipeline.queries.payments.summary(range);
  const pa = gradePayments(ledger, findings);
  const money = (minor: number) => `${(minor / 100).toFixed(2)} ${spec.payments?.currency}`;
  console.log("\nWho pays: payment-assurance's findings graded against the simulated provider's ledger");
  row('Card holds / webhooks delivered (late, some twice) ', `${pa.holds} / ${webhooks.length}`);
  row('Holds the provider settled right: flagged (must be 0) ', `${pa.falseFindings} of ${pa.settledRight}`);
  console.log(
    `  ${'Provider fault'.padEnd(20)}${'Expected finding'.padEnd(26)}${['Injected', 'Found', 'Kind', 'Money', 'Attempt', 'Missed'].map((h) => h.padStart(9)).join('')}`,
  );
  for (const f of PROVIDER_FAULTS) {
    const x = pa.byFault[f];
    console.log(
      `  ${f.padEnd(20)}${PAYMENT_LABELS[f].kind.padEnd(26)}${[x.injected, x.found, x.wrongKind, x.wrongMoney, x.wrongAttempt, x.missed].map((n) => String(n).padStart(9)).join('')}`,
    );
  }
  console.log(
    '  (Kind, Money, Attempt: found with the wrong kind, the wrong money, or on the wrong attempt.)',
  );
  row('Findings on references the provider never issued ', String(pa.strangers));
  const late = [...pipeline.stores.payments.payments.values()].reduce((n, s) => n + s.lateFacts, 0);
  row('Facts too late to count (must be 0) ', String(late));
  row(
    'Recommended: refund / release (truth) ',
    `${money(pa.atIssue.refundMinor)} / ${money(pa.atIssue.releaseMinor)}`,
  );
  const served = summary.atIssue.find((m) => m.currency === spec.payments?.currency);
  row(
    '... as the summary query serves it ',
    `${money(served?.refundMinor ?? 0)} / ${money(served?.releaseMinor ?? 0)}`,
  );
  row(
    'Matched by token / EVSE and time / not matched ',
    ['token', 'evse-time', 'none']
      .map((b) => findings.filter((x) => x.attempt.matchedBy === b).length)
      .join(' / '),
  );
  paymentsRight =
    pa.perfect &&
    late === 0 &&
    (served?.refundMinor ?? 0) === pa.atIssue.refundMinor &&
    (served?.releaseMinor ?? 0) === pa.atIssue.releaseMinor;
}
console.log(`\nDone in ${((performance.now() - started) / 1000).toFixed(1)} s`);
process.exit(
  a.matched === a.expected &&
    a.unexpected === 0 &&
    g.missing === 0 &&
    g.pattern.correct === g.pattern.answered &&
    pg.falsePatterns === 0 &&
    ng.wrong === 0 &&
    paymentsRight &&
    (g.meetsTargets || !targetsApply)
    ? 0
    : 1,
);
