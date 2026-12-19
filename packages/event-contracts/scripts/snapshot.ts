// Writes the released baseline for every topic. Run only when publishing a schema version on purpose.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TOPICS } from '../src/index.ts';

const dir = fileURLToPath(new URL('../baseline/', import.meta.url));
mkdirSync(dir, { recursive: true });
for (const [topic, schema] of Object.entries(TOPICS)) {
  writeFileSync(`${dir}${topic}.json`, `${JSON.stringify(schema, null, 2)}\n`);
  console.log(`baseline written: ${topic}`);
}
