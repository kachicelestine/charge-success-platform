// Prints `make help` from the `target: ## description` comments in the Makefile.
import { readFileSync } from 'node:fs';

const lines = readFileSync(process.argv[2] ?? 'Makefile', 'utf8').split('\n');
for (const line of lines) {
  const m = /^([a-z-]+):.*?## (.*)$/.exec(line);
  if (m) console.log(`  ${m[1].padEnd(14)} ${m[2]}`);
}
