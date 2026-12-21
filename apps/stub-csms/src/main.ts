/**
 * Composition root of the stub CSMS: a minimal OCPP-J server that answers like the
 * ReferenceCsms the offline simulator uses, so live and offline runs see identical replies.
 * Development and test only; it is the CSMS-shaped hole a real CSMS (CitrineOS) fills.
 */
import { createServer } from 'node:http';
import { callError, callResult, parseFrame, versionOf } from '@csp/ocpp-protocol';
import { createLogger, MetricsRegistry, onShutdown, readConfig, startOpsServer } from '@csp/platform';
import { ReferenceCsms } from '@csp/testing';
import { WebSocketServer } from 'ws';

const log = createLogger('stub-csms');
const cfg = readConfig((e) => ({
  port: e.int('PORT', 9100),
  opsPort: e.int('OPS_PORT', 9465),
  pathPrefix: e.str('PATH_PREFIX', '/ocpp'),
}));
const metrics = new MetricsRegistry('csp_stub_csms');
const active = metrics.gauge('connections', 'Open charger connections');
const calls = metrics.counter('calls_total', 'CALLs answered, by action and outcome');

const csms = new ReferenceCsms();
const SUPPORTED = ['ocpp2.0.1', 'ocpp1.6', 'ocpp2.1'];
const server = createServer((_req, res) => res.writeHead(426).end());
const wss = new WebSocketServer({
  server,
  perMessageDeflate: false,
  handleProtocols: (offered) => [...offered].find((p) => SUPPORTED.includes(p)) ?? false,
});

wss.on('connection', (ws, req) => {
  const chargerId = decodeURIComponent((req.url ?? '').slice(cfg.pathPrefix.length + 1));
  const version = versionOf(ws.protocol);
  if (!version || !chargerId) {
    ws.close(1002, 'Unsupported subprotocol or missing charger ID');
    return;
  }
  active.set(wss.clients.size);
  ws.on('close', () => active.set(wss.clients.size));
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const frame = parseFrame(data.toString());
    if (!frame.ok) {
      ws.send(
        callError('-1', version === '1.6' ? 'FormationViolation' : 'FormatViolation', frame.error.reason),
      );
      return;
    }
    if (frame.value.type !== 'CALL') return; // replies to our own calls, SENDs: nothing to answer
    const { messageId, action, payload } = frame.value;
    const reply = csms.respond(
      chargerId,
      version,
      action,
      (payload ?? {}) as object,
      new Date().toISOString(),
    );
    calls.inc({ action, outcome: reply.kind });
    if (reply.kind === 'result') ws.send(callResult(messageId, reply.payload));
  });
});

server.listen(cfg.port, () => log.info({ port: cfg.port }, 'stub CSMS listening'));
const ops = startOpsServer({ port: cfg.opsPort, metrics, ready: () => server.listening });
onShutdown(log, [
  {
    name: 'close connections',
    close: async () => {
      for (const c of wss.clients) c.close(1001, 'CSMS shutting down');
      await new Promise<void>((r) => wss.close(() => r()));
    },
  },
  { name: 'http', close: () => new Promise<void>((r) => server.close(() => r())) },
  { name: 'ops', close: () => new Promise<void>((r) => ops.close(() => r())) },
]);
