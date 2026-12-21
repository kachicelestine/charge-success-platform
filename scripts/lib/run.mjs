import { spawnSync } from 'node:child_process';

// cmd.exe quoting: wrap in double quotes, double any embedded quote. Only used for .cmd shims.
const quote = (a) => (/^[\w./:=@+-]+$/.test(a) ? a : `"${a.replaceAll('"', '""')}"`);

/**
 * Runs a command and returns trimmed stdout, or null if it failed or is missing.
 *
 * Executables are spawned directly, so arguments reach them intact. On Windows, npm-installed
 * tools (pnpm, npx) are .cmd shims that Node only runs through a shell; for those we retry with
 * one pre-quoted command line, never an args array with `shell: true` (DEP0190).
 */
export const run = (cmd, args = []) => {
  let r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.error && process.platform === 'win32') {
    r = spawnSync([cmd, ...args].map(quote).join(' '), { encoding: 'utf8', shell: true });
  }
  return r.status === 0 ? r.stdout.trim() : null;
};

export const json = (cmd, args) => {
  const out = run(cmd, args);
  if (out === null) return null;
  try {
    return JSON.parse(out);
  } catch {
    // some docker commands print one JSON object per line
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
};
