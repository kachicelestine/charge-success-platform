// `make up` preflight: exclusive mode. One portfolio project gets the whole machine.
//   1. Docker must be running (`doctor.mjs --stack`: the stack needs nothing else on the host).
//   2. Running stacks of the sibling projects (compose projects osw, bhc, bph) are STOPPED, not
//      removed: containers and volumes are kept, so `make up` there brings them straight back.
//   3. Warns about any other container using more than 1 GB of memory or 50% of a CPU.
//   4. Prints the resource tier from `docker info`.
import { spawnSync } from 'node:child_process';
import { json, run } from './lib/run.mjs';

const SIBLINGS = ['osw', 'bhc', 'bph'];
const SELF = 'csp';

if (spawnSync(process.execPath, ['scripts/doctor.mjs', '--stack'], { stdio: 'inherit' }).status !== 0) {
  console.error('\npreflight: doctor failed; fix the tools above first.');
  process.exit(1);
}

const projects = json('docker', ['compose', 'ls', '--format', 'json']) ?? [];
for (const p of projects.flat()) {
  if (SIBLINGS.includes(p.Name) && String(p.Status).includes('running')) {
    console.log(`preflight: stopping sibling stack "${p.Name}" (containers and volumes kept)`);
    spawnSync('docker', ['compose', '-p', p.Name, 'stop'], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  }
}

const stats = json('docker', ['stats', '--no-stream', '--format', '{{json .}}']) ?? [];
const toBytes = (s) => {
  const m = /([\d.]+)\s*([KMG]i?B|B)/.exec(s ?? '');
  if (!m) return 0;
  const unit = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30, KB: 1e3, MB: 1e6, GB: 1e9 }[m[2]] ?? 1;
  return Number(m[1]) * unit;
};
for (const s of [stats].flat()) {
  if (!s?.Name || s.Name.startsWith(`${SELF}-`)) continue;
  const mem = toBytes(String(s.MemUsage).split('/')[0]);
  const cpu = Number.parseFloat(s.CPUPerc);
  if (mem > 2 ** 30 || cpu > 50)
    console.warn(`preflight: warning: "${s.Name}" uses ${(mem / 2 ** 30).toFixed(1)} GiB and ${cpu}% CPU`);
}

const info = run('docker', ['info', '--format', '{{.NCPU}} {{.MemTotal}}']);
const [cpus = 0, mem = 0] = (info ?? '0 0').split(' ').map(Number);
const gib = mem / 2 ** 30;
const tier = cpus >= 8 && gib >= 30 ? 'cloud' : cpus >= 4 && gib >= 15 ? 'laptop' : 'ci';
console.log(
  `preflight: ${cpus} CPUs, ${gib.toFixed(1)} GiB → "${tier}" tier (limits: infra/compose/compose.yaml)`,
);
