// Fitness function: every bounded-context module has a README naming its purpose,
// events and ports, and exposes exactly one public entry point (src/index.ts). Fails CI otherwise.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REQUIRED = [/^##\s+Purpose/m, /^##\s+Events/m, /^##\s+Ports/m];
const problems = [];
const planned = [];

for (const name of readdirSync('modules')) {
  const dir = join('modules', name);
  const manifest = join(dir, 'package.json');
  if (!existsSync(manifest)) {
    planned.push(name);
    continue;
  }
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  const exportsField = JSON.stringify(pkg.exports);
  if (exportsField !== JSON.stringify({ '.': './src/index.ts' }))
    problems.push(
      `${name}: package.json "exports" must be exactly { ".": "./src/index.ts" } (got ${exportsField})`,
    );
  const readme = join(dir, 'README.md');
  if (!existsSync(readme)) {
    problems.push(`${name}: README.md is missing`);
    continue;
  }
  const text = readFileSync(readme, 'utf8');
  for (const re of REQUIRED)
    if (!re.test(text))
      problems.push(`${name}: README.md lacks a "${re.source.replace(/\^##\\s\+/, '## ')}" section`);
}

if (planned.length) console.log(`check-modules: planned (no code yet): ${planned.join(', ')}`);
if (problems.length) {
  console.error(`check-modules: ${problems.length} problem(s)\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(
  'check-modules: every implemented module has a README (purpose, events, ports) and one public entry point',
);
