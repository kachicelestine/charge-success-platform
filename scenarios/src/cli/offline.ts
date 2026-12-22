// Usage: node scenarios/src/cli/offline.ts [scenario=baseline] [seed | --seed=42]
// Runs a scenario through the real bounded contexts in memory and prints the headline numbers.
import { runOffline, SCENARIOS } from '../index.ts';

// live.ts and verify.ts take --seed=42; accept that form anywhere, or the seed as the second word.
const args = process.argv.slice(2);
const seedFlag = args.find((a) => a.startsWith('--seed='));
const [name = 'baseline', seedWord] = args.filter((a) => a !== seedFlag);
const base = SCENARIOS[name];
if (!base) {
  console.error(`Unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(2);
}
const seedArg = seedFlag?.slice('--seed='.length) ?? seedWord;
// Digits only: Number('') is 0, so an empty seed would otherwise run as seed 0.
if (seedArg !== undefined && !/^\d+$/.test(seedArg)) {
  console.error(`Invalid seed "${seedArg}". Use a whole number, e.g. 42 or --seed=42.`);
  process.exit(2);
}
const seed = seedArg === undefined ? base.seed : Number(seedArg);
const spec = { ...base, seed };
const started = performance.now();
const r = await runOffline(spec);
const pct = (v: number | null, scale = 100) => (v === null ? 'n/a' : `${(v * scale).toFixed(1)}%`);

console.log(
  `\nScenario "${r.scenario}" · seed ${r.seed} · ${r.chargers} simulated chargers · SIMULATED DATA`,
);
console.log('─'.repeat(64));
console.log(`Reported uptime (NEVI formula) ............ ${pct(r.reportedUptimePct, 1)}`);
console.log(`First-time charge success (FTCSR) ......... ${pct(r.ftcsr)}`);
console.log(`Attempt success rate (incl. retries) ...... ${pct(r.attemptSuccessRate)}`);
console.log(`Driver intents / attempts counted ......... ${r.intents} / ${r.attempts}`);
console.log(`OCPP frames processed ..................... ${r.frames}`);
console.log('Failures by reason:');
for (const [reason, n] of Object.entries(r.failureReasons)) console.log(`  ${reason.padEnd(28)} ${n}`);
console.log(`\nDone in ${((performance.now() - started) / 1000).toFixed(1)} s`);
