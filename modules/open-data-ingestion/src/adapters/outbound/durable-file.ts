import { mkdir, open, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/**
 * Makes a new directory entry survive a power cut. Linux and macOS need the parent directory
 * fsynced after a create or rename, and a failure there is an error: the write isn't durable.
 * Windows can't open a directory for that and doesn't need it, so it is skipped there and only there.
 */
export const syncDir = async (dir: string, platform: NodeJS.Platform = process.platform): Promise<void> => {
  if (platform === 'win32') return;
  const fh = await open(dir, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
};

/**
 * Creates directories under `root` durably: every directory's entry lives in its parent, so each
 * parent from `dir` up to `root` is synced. A directory counts as durable only once that has
 * succeeded in this process, so one that a failed or crashed attempt left behind is synced again.
 */
export const durableDirectories = (root: string): ((dir: string) => Promise<void>) => {
  const top = resolve(root);
  const done = new Set<string>();
  return async (dir) => {
    const target = resolve(dir);
    if (done.has(target)) return;
    await mkdir(target, { recursive: true });
    for (let d = target; d !== top && dirname(d) !== d; d = dirname(d)) await syncDir(dirname(d));
    done.add(target);
  };
};

/** Writes a file so a crash leaves either nothing or the whole file: temp file, fsync, rename. */
export const writeDurably = async (path: string, data: Uint8Array): Promise<void> => {
  const tmp = `${path}.${process.pid}.tmp`;
  const fh = await open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
  await syncDir(dirname(path));
};
