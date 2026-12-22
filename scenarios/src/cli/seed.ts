// Usage: node scenarios/src/cli/seed.ts   (env: SCENARIO=smoke|baseline|none, SEED, SEED_STATE,
//                                          SEED_CHECK=1 to validate SCENARIO and exit)
// The stack's one-shot `seed` service: loads the demo fleet on first start, so `docker compose up`
// is the only command a reviewer needs. Plays the scenario through the gateway (live.ts), then
// checks the stored evidence (verify.ts). Exit code 0 means the stack holds verified data.
// It never loads over existing data: the evidence store would hold every frame twice and fail
// verification's exactly-once check. SEED_STATE names a file kept with the stack's data that says
// whether a load is under way or verified, so a later start can tell a verified load (skip) from one
// that was stopped or failed (refuse, with the reset command). To load again, start from empty.
// SIMULATED DATA.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SCENARIOS } from '../index.ts';

const RESET =
  "Reload from empty (removes this stack's simulated data): `make demo`, or `docker compose down --volumes` and then `docker compose up -d --wait`.";

const name = process.env['SCENARIO'] || 'smoke';
const spec = SCENARIOS[name];
if (!spec && name !== 'none') {
  console.error(`Unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}, none`);
  process.exit(2);
}
if (process.env['SEED_CHECK'] === '1') {
  console.log(`Scenario "${name}": known.`); // `make demo` checks this before it removes any data
  process.exit(0);
}
if (!spec) {
  console.log('SCENARIO=none: starting with an empty stack.');
  process.exit(0);
}
const seed = process.env['SEED'] || String(spec.seed);
const api = process.env['API_URL'] ?? 'http://localhost:10010';
const from = spec.start.slice(0, 10);
const to = new Date(Date.parse(spec.start) + spec.days * 86_400_000).toISOString().slice(0, 10);

type SeedState = { status: 'loading' | 'verified'; scenario: string; seed: string; at: string };
const statePath = process.env['SEED_STATE'];
const readState = (): SeedState | null =>
  statePath && existsSync(statePath) ? (JSON.parse(readFileSync(statePath, 'utf8')) as SeedState) : null;
const writeState = (status: SeedState['status']): void => {
  if (!statePath) return;
  const state: SeedState = { status, scenario: name, seed, at: new Date().toISOString() };
  writeFileSync(`${statePath}.tmp`, `${JSON.stringify(state)}\n`);
  renameSync(`${statePath}.tmp`, statePath); // never a half-written state
};

/** Attempts the API already holds in the scenario's window, waiting up to 2 minutes for the API. */
const attemptsLoaded = async (): Promise<number> => {
  for (let tries = 1; ; tries++) {
    try {
      const r = await fetch(`${api}/v1/fleet/summary?from=${from}&to=${to}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { counts } = (await r.json()) as { counts: Record<string, number> };
      return (counts['succeeded'] ?? 0) + (counts['failed'] ?? 0) + (counts['open'] ?? 0);
    } catch (e) {
      if (tries >= 40) throw new Error(`the API at ${api} did not answer: ${(e as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }
};

const state = readState();
if (state?.status === 'verified') {
  const same = state.scenario === name && state.seed === seed;
  console.log(
    same
      ? `Demo data is already loaded and verified (${name}, seed ${seed}). Nothing to do.`
      : `This stack already holds verified data for ${state.scenario} (seed ${state.seed}). To load ${name} (seed ${seed}) instead: make demo SCENARIO=${name} SEED=${seed}`,
  );
  process.exit(0);
}
if (state?.status === 'loading') {
  console.error(
    `A load of ${state.scenario} (seed ${state.seed}) started at ${state.at} did not finish: it was stopped or failed, so the data it left can't be verified.\n${RESET}`,
  );
  process.exit(1);
}
const loaded = await attemptsLoaded();
if (loaded > 0) {
  if (!statePath) {
    console.log(`Demo data is already loaded (${loaded} attempts, ${from} to ${to}). Nothing to do.`);
    process.exit(0);
  }
  console.error(
    `This stack already holds ${loaded} attempts that this service did not load and verify.\n${RESET}`,
  );
  process.exit(1);
}

writeState('loading');
for (const step of ['live.ts', 'verify.ts']) {
  const script = fileURLToPath(new URL(step, import.meta.url));
  const { status } = spawnSync(process.execPath, [script, name, `--seed=${seed}`], { stdio: 'inherit' });
  if (status !== 0) process.exit(status ?? 1);
}
writeState('verified');
console.log(`\nDemo data loaded and verified. Dashboard: http://localhost:10030/?from=${from}&to=${to}`);
