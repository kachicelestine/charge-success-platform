// Fitness function: docs/domain/context-map.md must mention every published
// integration topic and every implemented bounded context, so the map cannot silently drift.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAP = 'docs/domain/context-map.md';
if (!existsSync(MAP)) {
  console.error(`check-context-map: ${MAP} is missing`);
  process.exit(1);
}
const map = readFileSync(MAP, 'utf8');
const { TOPICS } = await import(pathToFileURL('packages/event-contracts/src/index.ts').href);
const modules = readdirSync('modules').filter((m) => existsSync(join('modules', m, 'package.json')));

const missing = [
  ...Object.keys(TOPICS)
    .filter((t) => !map.includes(t))
    .map((t) => `topic ${t}`),
  ...modules.filter((m) => !map.includes(m)).map((m) => `module ${m}`),
];
if (missing.length) {
  console.error(`check-context-map: ${MAP} does not mention: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(
  `check-context-map: ${Object.keys(TOPICS).length} topics and ${modules.length} modules are on the map`,
);
