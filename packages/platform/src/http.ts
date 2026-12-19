import { createServer, type Server } from 'node:http';
import type { MetricsRegistry } from './metrics.ts';

/**
 * Liveness, readiness and metrics for worker processes. `/readyz` returns 503 until every
 * readiness check passes (e.g. Kafka connected, migrations applied).
 */
export const startOpsServer = (opts: {
  readonly port: number;
  readonly metrics: MetricsRegistry;
  readonly ready: () => boolean | Promise<boolean>;
}): Server => {
  const server = createServer(async (req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    } else if (req.url === '/readyz') {
      const ok = await opts.ready();
      res.writeHead(ok ? 200 : 503, { 'content-type': 'text/plain' }).end(ok ? 'ready' : 'not ready');
    } else if (req.url === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(opts.metrics.render());
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(opts.port);
  return server;
};
