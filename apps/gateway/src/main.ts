/**
 * Composition root of the gateway deployable: config → WAL → proxy → shipper → ops. Wiring only.
 */
import { createServer } from 'node:http';
import {
  connectKafka,
  createLogger,
  MetricsRegistry,
  onShutdown,
  startOpsServer,
  trackEventLoopDelay,
} from '@csp/platform';
import { loadConfig } from './config.ts';
import { startProxy } from './proxy.ts';
import { startShipper } from './shipper.ts';
import { Wal } from './wal/wal.ts';
import { walSink } from './wal-sink.ts';

const log = createLogger('gateway');
const cfg = loadConfig();
const metrics = new MetricsRegistry('csp_gateway');
trackEventLoopDelay(metrics);

const wal = await Wal.open(cfg.wal);
const walGauges = {
  disk: metrics.gauge('wal_disk_bytes', 'Bytes of WAL segments on disk'),
  backlog: metrics.gauge('wal_backlog_bytes', 'Acknowledged bytes not yet shipped to Kafka'),
  refused: metrics.gauge('wal_refused_entries', 'Records refused because the WAL was full or failed'),
};
setInterval(() => {
  const s = wal.stats();
  walGauges.disk.set(s.diskBytes);
  walGauges.backlog.set(wal.backlogBytes());
  walGauges.refused.set(s.refusedEntries);
}, 2_000).unref();

const server = createServer((_req, res) => {
  res
    .writeHead(426, { 'content-type': 'text/plain', upgrade: 'websocket' })
    .end('OCPP-J over WebSocket only');
});
const proxy = startProxy({
  server,
  upstreamUrl: cfg.upstreamUrl,
  pathPrefix: cfg.pathPrefix,
  sink: walSink(wal),
  log,
  metrics,
});
server.listen(cfg.port, () => log.info({ port: cfg.port, upstream: cfg.upstreamUrl }, 'gateway listening'));

const shipper = startShipper({
  wal,
  topic: cfg.topic,
  log,
  metrics,
  producer: async () =>
    (await connectKafka({ brokers: cfg.kafkaBrokers, clientId: 'csp-gateway', log })).producer(),
});

// Readiness never depends on Kafka: the gateway must keep proxying when the pipeline is down.
const ops = startOpsServer({ port: cfg.opsPort, metrics, ready: () => server.listening });

onShutdown(log, [
  { name: 'drain connections', close: () => proxy.drain(cfg.drainMs) },
  { name: 'stop listening', close: () => new Promise<void>((r) => server.close(() => r())) },
  { name: 'flush wal', close: () => wal.flush() },
  {
    name: 'ship backlog',
    close: async () => {
      const until = Date.now() + 5_000;
      while (wal.backlogBytes() > 0 && shipper.healthy() && Date.now() < until) await wal.waitForData(100);
      await shipper.close();
    },
  },
  { name: 'close wal', close: () => wal.close() },
  { name: 'ops server', close: () => new Promise<void>((r) => ops.close(() => r())) },
]);
