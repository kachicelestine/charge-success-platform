// Usage: node scenarios/src/cli/seed.ts   (env: SCENARIO=smoke|baseline|none, SEED)
// The stack's one-shot `seed` service: loads the demo fleet on first start, so `docker compose up`
// is the only command a reviewer needs. When the scenario's window already has attempts it does
// nothing, so restarting the stack never replays. It never replays over existing data: the evidence
// store would hold every frame twice and fail verification's exactly-once check. To load again,
// start from empty (`make demo`).
// Plays the scenario through the gateway (live.ts), then checks the stored evidence (verify.ts).
// SIMULATED DATA.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCENARIOS } from '../index.ts';

const name = process.env['SCENARIO'] || 'smoke';
if (name === 'none') {
  console.log('SCENARIO=none: starting with an empty stack.');
  process.exit(0);
}
const spec = SCENARIOS[name];
if (!spec) {
  console.error(`Unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(2);
}
const seed = process.env['SEED'] || String(spec.seed);
const api = process.env['API_URL'] ?? 'http://localhost:10010';
const from = spec.start.slice(0, 10);
const to = new Date(Date.parse(spec.start) + spec.days * 86_400_000).toISOString().slice(0, 10);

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

const loaded = await attemptsLoaded();
if (loaded > 0) {
  console.log(`Demo data is already loaded (${loaded} attempts, ${from} to ${to}). Nothing to do.`);
  process.exit(0);
}

for (const step of ['live.ts', 'verify.ts']) {
  const script = fileURLToPath(new URL(step, import.meta.url));
  const { status } = spawnSync(process.execPath, [script, name, `--seed=${seed}`], { stdio: 'inherit' });
  if (status !== 0) process.exit(status ?? 1);
}
console.log(`\nDemo data loaded. Dashboard: http://localhost:10030/?from=${from}&to=${to}`);
