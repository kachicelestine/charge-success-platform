import { open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Makes a new directory entry survive a power cut. Linux needs the parent directory fsynced after a
 * create or rename; Windows can't open a directory for that and doesn't need it, so it is skipped.
 */
export const syncDir = async (dir: string): Promise<void> => {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(dir, 'r');
    await fh.sync();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EISDIR' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EINVAL') throw e;
  } finally {
    await fh?.close();
  }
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
