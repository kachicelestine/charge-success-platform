#!/usr/bin/env node
// Runs a workspace task through Turborepo (cached, affected-aware). If the turbo binary cannot
// start — e.g. Windows Smart App Control blocks unsigned binaries — it falls back to pnpm's
// topological recursive runner with the same concurrency. Never weaken the host policy to fix it.
import { spawnSync } from 'node:child_process';

const [task, ...rest] = process.argv.slice(2);
if (!task) {
  console.error('usage: node scripts/tasks.mjs <task> [turbo args]');
  process.exit(2);
}
// pnpm is a .cmd shim on Windows, which Node only runs through a shell. Pass one pre-quoted
// command line there, never an args array with `shell: true` (unquoted; DEP0190).
const quote = (a) => (/^[\w./:=@+-]+$/.test(a) ? a : `"${a.replaceAll('"', '""')}"`);
const pnpm = (args, opts) =>
  process.platform === 'win32'
    ? spawnSync(['pnpm', ...args].map(quote).join(' '), { ...opts, shell: true })
    : spawnSync('pnpm', args, opts);

// Quiet by default; an explicit --output-logs from the caller wins (turbo rejects the flag twice).
const logs = rest.some((a) => a.startsWith('--output-logs')) ? [] : ['--output-logs=errors-only'];
const turbo = pnpm(['exec', 'turbo', 'run', task, ...logs, ...rest], {
  stdio: 'inherit',
});
if (turbo.status === 0) process.exit(0);

const blocked =
  turbo.error !== undefined ||
  turbo.status === null ||
  (turbo.status === 1 && process.platform === 'win32' && probeBlocked());
if (!blocked) process.exit(turbo.status ?? 1);

console.warn(`\n⚠ turbo could not start on this host; running "${task}" with pnpm -r (no cache).\n`);
const fallback = pnpm(['-r', '--workspace-concurrency=3', '--if-present', 'run', task], { stdio: 'inherit' });
process.exit(fallback.status ?? 1);

function probeBlocked() {
  const probe = pnpm(['exec', 'turbo', '--version'], { encoding: 'utf8' });
  return probe.status !== 0;
}
