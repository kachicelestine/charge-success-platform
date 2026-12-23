// Usage: node scenarios/src/cli/accuracy.ts [scenario=mixed-faults] [--seed=N]
// Runs a scenario offline and grades the pipeline's attempts against the simulator's per-intent
// manifest and the hidden fault labels. This CLI is the verifier: it may read ground-truth/, and
// nothing it reads is ever given to the pipeline. Exits 1 if any attempt is wrong, missing or extra.
import { checkAttempts, type FaultDomain, summariseTruth } from '../ground-truth/index.ts';
import { playOffline, SCENARIOS } from '../index.ts';

const DAY = 86_400_000;
const args = process.argv.slice(2);
const seedFlag = args.find((a) => a.startsWith('--seed='));
const [name = 'mixed-faults'] = args.filter((a) => a !== seedFlag);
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
const spec = { ...base, seed: seedArg === undefined ? base.seed : Number(seedArg) };
const started = performance.now();
const { pipeline, manifest } = await playOffline(spec);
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
console.log('  Attribution accuracy: graded once diagnostics exists (design doc 0002, slices 4 and 5).');
console.log(`\nDone in ${((performance.now() - started) / 1000).toFixed(1)} s`);
process.exit(a.matched === a.expected && a.unexpected === 0 ? 0 : 1);
