// Places pinned, prebuilt native addons into an installed pnpm tree, in place of the packages'
// own install scripts (which pnpm blocks; ADR 0010). Each download is verified against a sha256
// in native-binaries.json, then loaded once so a libc or ABI mismatch fails the image build,
// not the container. Usage (inside the image build): node infra/docker/fetch-native.mjs [root]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.argv[2] ?? process.cwd();
const manifest = JSON.parse(readFileSync(new URL('./native-binaries.json', import.meta.url), 'utf8'));
const require = createRequire(import.meta.url);

const installed = (pkg, version) => {
  const store = join(root, 'node_modules', '.pnpm');
  if (!existsSync(store)) return [];
  const prefix = `${pkg.replace('/', '+')}@${version}`;
  return readdirSync(store)
    .filter((d) => d === prefix || d.startsWith(`${prefix}_`))
    .map((d) => join(store, d, 'node_modules', pkg));
};

/** GET with a per-try timeout and bounded retries: a stalled link must fail the build, not hang it. */
const download = async (url, tries = 4) => {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (i >= tries) throw new Error(`fetch-native: ${url}: ${e.message}`);
      console.log(`fetch-native: try ${i} failed (${e.message}), retrying`);
      await new Promise((r) => setTimeout(r, 2_000 * i));
    }
  }
};

for (const b of manifest.binaries) {
  const dirs = installed(b.package, b.version);
  if (dirs.length === 0) {
    console.log(`fetch-native: ${b.package}@${b.version} not in this install, skipped`);
    continue;
  }
  if (process.versions.modules !== b.nodeAbi) {
    throw new Error(
      `fetch-native: ${b.package} is pinned for Node ABI ${b.nodeAbi}, this Node is ${process.versions.modules}. Re-pin native-binaries.json.`,
    );
  }
  const expected = b.sha256[process.arch];
  if (!expected) throw new Error(`fetch-native: no pinned ${b.package} binary for ${process.arch}`);

  const url = b.url.replace('{arch}', process.arch);
  const body = await download(url);
  const actual = createHash('sha256').update(body).digest('hex');
  if (actual !== expected) {
    throw new Error(`fetch-native: sha256 mismatch for ${url}\n  expected ${expected}\n  actual   ${actual}`);
  }

  const archive = join(tmpdir(), `${actual}.tar.gz`);
  writeFileSync(archive, body);
  try {
    for (const dir of dirs) {
      const into = join(dir, b.into);
      mkdirSync(into, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', into, b.member], { stdio: 'inherit' });
      require(join(into, b.member)); // smoke-load: proves glibc and ABI compatibility
      console.log(
        `fetch-native: ${b.package}@${b.version} (${process.arch}, sha256 ${actual.slice(0, 12)}…) → ${into}`,
      );
    }
  } finally {
    rmSync(archive, { force: true });
  }
}
