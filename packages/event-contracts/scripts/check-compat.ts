// CI gate: every topic schema must stay compatible with its released baseline (see src/compat.ts).
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compareSchemas, type JsonSchema, TOPICS } from '../src/index.ts';

const dir = fileURLToPath(new URL('../baseline/', import.meta.url));
let failed = false;
for (const [topic, schema] of Object.entries(TOPICS)) {
  const file = `${dir}${topic}.json`;
  if (!existsSync(file)) {
    console.error(
      `✖ ${topic}: no baseline. Run \`pnpm --filter @csp/event-contracts snapshot\` when releasing it.`,
    );
    failed = true;
    continue;
  }
  const baseline = JSON.parse(readFileSync(file, 'utf8')) as JsonSchema;
  const breaks = compareSchemas(baseline, schema as JsonSchema);
  if (breaks.length === 0) {
    console.log(`✔ ${topic}: compatible with baseline`);
  } else {
    failed = true;
    console.error(`✖ ${topic}: ${breaks.length} breaking change(s). Publish a new topic version instead.`);
    for (const b of breaks) console.error(`    ${b.path}: ${b.rule}`);
  }
}
process.exit(failed ? 1 : 0);
