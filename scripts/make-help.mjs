// Prints `make help` from the `target: ## description` comments in the Makefile.
import { readFileSync } from 'node:fs';

const lines = readFileSync(process.argv[2] ?? 'Makefile', 'utf8').split('\n');
const targets = lines.flatMap((line) => {
  const m = /^([a-z-]+):.*?## (.*)$/.exec(line);
  return m ? [{ name: m[1], text: m[2] }] : [];
});
const width = Math.max(...targets.map((t) => t.name.length));
for (const t of targets) console.log(`  ${t.name.padEnd(width)}  ${t.text}`);
