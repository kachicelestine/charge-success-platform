import type { Logger } from './logger.ts';

/**
 * Graceful shutdown: on SIGTERM/SIGINT run closers in order (stop intake → drain → flush →
 * disconnect), each bounded by a timeout, then exit. A second signal forces exit.
 */
export const onShutdown = (
  log: Logger,
  closers: readonly { name: string; close: () => Promise<void> }[],
  timeoutMs = 30_000,
) => {
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info({ signal }, 'shutting down');
    for (const c of closers) {
      const started = Date.now();
      try {
        await Promise.race([
          c.close(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
        ]);
        log.info({ step: c.name, ms: Date.now() - started }, 'closed');
      } catch (e) {
        log.error({ step: c.name, err: e }, 'close failed');
      }
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
};
