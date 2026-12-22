// `make doctor`: checks every tool this project needs against the pinned versions.
// Exit code 1 if anything required is missing or wrong. Read-only.
// --stack: only what running the stack needs (Docker and Compose). Node, pnpm and Git are then
// reported but not required: every service, the demo seeder included, runs in a container.
import { readFileSync } from 'node:fs';
import { run } from './lib/run.mjs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const wantNode = readFileSync('.node-version', 'utf8').trim();
const wantPnpm = pkg.packageManager.split('@')[1];
const ver = (s) => s?.match(/\d+\.\d+(\.\d+)?/)?.[0] ?? null;
const atLeast = (have, want) => {
  const a = have.split('.').map(Number);
  const b = want.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

const stack = process.argv.includes('--stack');
const checks = [
  {
    tool: 'node',
    want: `= ${wantNode}`,
    have: process.versions.node,
    ok: (v) => v === wantNode,
    required: !stack,
  },
  {
    tool: 'pnpm',
    want: `= ${wantPnpm}`,
    have: ver(run('pnpm', ['--version'])),
    ok: (v) => v === wantPnpm,
    required: !stack,
  },
  {
    tool: 'docker',
    want: '>= 29.0',
    have: ver(run('docker', ['version', '--format', '{{.Server.Version}}'])),
    ok: (v) => atLeast(v, '29.0'),
    required: true,
    hint: 'Start Docker Desktop',
  },
  {
    tool: 'docker compose',
    want: '>= 2.30',
    have: ver(run('docker', ['compose', 'version', '--short'])),
    ok: (v) => atLeast(v, '2.30'),
    required: true,
  },
  {
    tool: 'git',
    want: '>= 2.40',
    have: ver(run('git', ['--version'])),
    ok: (v) => atLeast(v, '2.40'),
    required: !stack,
  },
  {
    tool: 'make',
    want: '>= 4.0',
    have: ver(run('make', ['--version'])),
    ok: (v) => atLeast(v, '4.0'),
    required: false,
  },
  { tool: 'gh', want: 'any', have: ver(run('gh', ['--version'])), ok: () => true, required: false },
];

let failed = 0;
console.log(`Charge Success Platform: doctor${stack ? ' (running the stack: Docker only)' : ''}\n`);
for (const c of checks) {
  const good = c.have !== null && c.ok(c.have);
  if (!good && c.required) failed++;
  const mark = good ? 'ok  ' : c.required ? 'FAIL' : 'warn';
  console.log(
    `  ${mark}  ${c.tool.padEnd(15)} have ${String(c.have ?? 'missing').padEnd(10)} want ${c.want}${!good && c.hint ? `  (${c.hint})` : ''}`,
  );
}
const info = run('docker', ['info', '--format', '{{.NCPU}} {{.MemTotal}}']);
if (info) {
  const [cpus, mem] = info.split(' ').map(Number);
  console.log(`\n  Docker VM: ${cpus} CPUs, ${(mem / 2 ** 30).toFixed(1)} GiB`);
}
console.log(
  failed
    ? `\n${failed} required tool(s) need attention. Run: make bootstrap`
    : '\nAll required tools present.',
);
process.exit(failed ? 1 : 0);
