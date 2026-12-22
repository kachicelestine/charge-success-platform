// Places pinned, prebuilt native addons into an installed pnpm tree, in place of the packages'
// own install scripts (which pnpm blocks; ADR 0010). Each binary is verified against a sha256
// in native-binaries.json, then loaded once so a libc or ABI mismatch fails the image build,
// not the container. Two steps of the image build (infra/docker/node-app.Dockerfile):
//   node infra/docker/fetch-native.mjs --download <dir>   download and verify every pinned binary
//                                                         into <dir>, once for all images
//   NATIVE_DIR=<dir> node infra/docker/fetch-native.mjs [root]
//                                                         place them into the install at [root];
//                                                         downloads only what <dir> lacks
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const manifest = JSON.parse(readFileSync(new URL('./native-binaries.json', import.meta.url), 'utf8'));
const require = createRequire(import.meta.url);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Every version of `pkg` in the install at `root`, with the package directory of each copy. */
const installed = (root, pkg) => {
  const store = join(root, 'node_modules', '.pnpm');
  if (!existsSync(store)) return [];
  const prefix = `${pkg.replace('/', '+')}@`;
  return readdirSync(store)
    .filter((d) => d.startsWith(prefix))
    .map((d) => ({
      version: d.slice(prefix.length).split('_')[0],
      dir: join(store, d, 'node_modules', pkg),
    }));
};

/** GET with a per-try timeout and bounded retries: a stalled link must fail the build, not hang it. */
const download = async (url, tries = 6) => {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`answered ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      const why = e.cause?.code ? `${e.message}: ${e.cause.code}` : e.message;
      if (i >= tries) throw new Error(`fetch-native: ${url}: ${why}`);
      console.log(`fetch-native: try ${i} failed (${why}), retrying`);
      await new Promise((r) => setTimeout(r, 3_000 * i));
    }
  }
};

/** The pinned binary for this Node and architecture, verified: from `dir` when it holds it, else downloaded. */
const obtain = async (b, dir) => {
  if (process.versions.modules !== b.nodeAbi) {
    throw new Error(
      `fetch-native: ${b.package} is pinned for Node ABI ${b.nodeAbi}, this Node is ${process.versions.modules}. Re-pin native-binaries.json.`,
    );
  }
  const expected = b.sha256[process.arch];
  if (!expected) throw new Error(`fetch-native: no pinned ${b.package} binary for ${process.arch}`);
  const url = b.url.replace('{arch}', process.arch);
  const kept = dir ? join(dir, `${expected}.tar.gz`) : null;
  if (kept && existsSync(kept)) {
    const body = readFileSync(kept);
    if (sha256(body) === expected) return { body, sha: expected };
    console.log(`fetch-native: ${kept} fails its sha256, ignored`);
  }
  const body = await download(url);
  const actual = sha256(body);
  if (actual !== expected) {
    throw new Error(`fetch-native: sha256 mismatch for ${url}\n  expected ${expected}\n  actual   ${actual}`);
  }
  return { body, sha: actual };
};

if (process.argv[2] === '--download') {
  const dir = process.argv[3];
  if (!dir) throw new Error('fetch-native: --download needs a directory');
  mkdirSync(dir, { recursive: true });
  for (const b of manifest.binaries) {
    const { body, sha } = await obtain(b, null);
    writeFileSync(join(dir, `${sha}.tar.gz`), body);
    console.log(
      `fetch-native: ${b.package}@${b.version} (${process.arch}, sha256 ${sha.slice(0, 12)}…) → ${dir}`,
    );
  }
} else {
  const root = process.argv[2] ?? process.cwd();
  for (const b of manifest.binaries) {
    const copies = installed(root, b.package);
    const stray = [...new Set(copies.map((c) => c.version).filter((v) => v !== b.version))];
    if (stray.length > 0) {
      // A version bump without a re-pin would otherwise build an image whose Kafka import fails.
      throw new Error(
        `fetch-native: ${b.package} ${stray.join(', ')} is installed but ${b.version} is pinned. Re-pin native-binaries.json.`,
      );
    }
    const dirs = copies.map((c) => c.dir);
    if (dirs.length === 0) {
      console.log(`fetch-native: ${b.package} not in this install, skipped`);
      continue;
    }
    const { body, sha } = await obtain(b, process.env['NATIVE_DIR']);
    const archive = join(tmpdir(), `${sha}.tar.gz`);
    writeFileSync(archive, body);
    try {
      for (const dir of dirs) {
        const into = join(dir, b.into);
        mkdirSync(into, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', into, b.member], { stdio: 'inherit' });
        require(join(into, b.member)); // smoke-load: proves glibc and ABI compatibility
        console.log(
          `fetch-native: ${b.package}@${b.version} (${process.arch}, sha256 ${sha.slice(0, 12)}…) → ${into}`,
        );
      }
    } finally {
      rmSync(archive, { force: true });
    }
  }
}
