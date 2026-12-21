import { randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { isSubprotocol } from '@csp/ocpp-protocol';
import { LATENCY_MS_BUCKETS, type Logger, type MetricsRegistry } from '@csp/platform';
import { ChargerId } from '@csp/shared-kernel';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import { ConnectionMirror, type MirrorSink } from './mirror.ts';

export type ProxyOptions = {
  readonly server: Server;
  /** e.g. ws://csms:9100/ocpp — the charger ID is appended as the last path segment. */
  readonly upstreamUrl: string;
  readonly pathPrefix: string;
  readonly sink: MirrorSink;
  readonly log: Logger;
  readonly metrics: MetricsRegistry;
  readonly maxPayloadBytes?: number;
  readonly upstreamTimeoutMs?: number;
};

/** Close codes a peer may legally send. 1005/1006 describe a missing or abnormal close. */
const sendable = (code: number) =>
  code === 1000 ||
  (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
  (code >= 3000 && code <= 4999);

const mirrorClose = (peer: WebSocket, code: number, reason: Buffer) => {
  if (peer.readyState === WebSocket.CLOSED || peer.readyState === WebSocket.CLOSING) return;
  if (code === 1006)
    peer.terminate(); // the other side vanished: vanish too, as a TCP drop would
  else if (sendable(code)) peer.close(code, reason);
  else peer.close();
};

const reject = (socket: Duplex, status: number, text: string) => {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

const asText = (data: RawData): string =>
  Array.isArray(data)
    ? Buffer.concat(data).toString('utf8')
    : Buffer.from(data as ArrayBuffer).toString('utf8');

/**
 * The in-path OCPP-J proxy (ADR 0001). Transparent: the upstream CSMS negotiates the subprotocol
 * and authenticates the charger (the Authorization header is forwarded); the gateway only relays
 * frames and mirrors them. Fail-open: the mirror is a non-blocking side effect after the relay,
 * so nothing downstream of the gateway can delay or drop a charger's traffic.
 */
export const startProxy = (opts: ProxyOptions) => {
  const bootId = randomBytes(4).toString('hex');
  const maxPayload = opts.maxPayloadBytes ?? 4 * 1024 * 1024;
  const chosen = new WeakMap<IncomingMessage, string>();
  const live = new Map<string, { downstream: WebSocket; upstream: WebSocket; mirror: ConnectionMirror }>();
  let connections = 0;
  let draining = false;

  const m = {
    active: opts.metrics.gauge('connections', 'Open charger connections'),
    opened: opts.metrics.counter('connections_total', 'Connection attempts by outcome'),
    frames: opts.metrics.counter('frames_total', 'Relayed frames by direction'),
    bytes: opts.metrics.counter('frame_bytes_total', 'Relayed bytes by direction'),
    unreported: opts.metrics.counter('mirror_unreported_gap_total', 'Mirror records lost with no MirrorGap'),
    rejectedIds: opts.metrics.counter('rejected_ids_total', 'Upgrades refused for an invalid charger ID'),
    handlerMs: opts.metrics.histogram(
      'frame_handler_ms',
      'Gateway time per frame (relay, then mirror), by direction',
      LATENCY_MS_BUCKETS,
    ),
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
    perMessageDeflate: false,
    clientTracking: false,
    handleProtocols: (_offered, req) => chosen.get(req) || false,
  });

  const bridge = (chargerId: string, downstream: WebSocket, upstream: WebSocket, req: IncomingMessage) => {
    const connectionId = `${chargerId}~${bootId}.${++connections}`;
    const mirror = new ConnectionMirror({ chargerId, connectionId, sink: opts.sink });
    live.set(connectionId, { downstream, upstream, mirror });
    m.active.set(live.size);
    m.opened.inc({ outcome: 'bridged' });
    const remote = req.socket.remoteAddress;
    mirror.opened(upstream.protocol, remote);

    const relay = (from: WebSocket, to: WebSocket, direction: 'ChargerToCsms' | 'CsmsToCharger') => {
      from.on('message', (data, isBinary) => {
        // Added latency = this handler (it runs before the next frame) + event-loop delay (queueing).
        const t0 = performance.now();
        if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary });
        m.frames.inc({ direction });
        // Mirror after relaying: analytics never sits in front of charging.
        if (!isBinary) {
          const raw = asText(data);
          m.bytes.inc({ direction }, raw.length);
          mirror.frame(direction, raw);
        }
        m.handlerMs.observe(performance.now() - t0, { direction });
      });
    };
    relay(downstream, upstream, 'ChargerToCsms');
    relay(upstream, downstream, 'CsmsToCharger');

    const ended = () => {
      if (!live.delete(connectionId)) return;
      m.active.set(live.size);
      if (mirror.unreportedGap > 0) m.unreported.inc({}, mirror.unreportedGap);
    };
    downstream.on('close', (code, reason) => {
      mirror.close(code, reason.toString(), 'Charger');
      mirrorClose(upstream, code, reason);
      ended();
    });
    upstream.on('close', (code, reason) => {
      mirror.close(code, reason.toString(), 'Csms');
      mirrorClose(downstream, code, reason);
      ended();
    });
    downstream.on('error', (e) => opts.log.debug({ connectionId, err: e }, 'charger socket error'));
    upstream.on('error', (e) => opts.log.debug({ connectionId, err: e }, 'csms socket error'));
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => undefined);
    if (draining) return reject(socket, 503, 'Service Unavailable');
    const url = new URL(req.url ?? '/', 'http://gateway');
    const prefix = `${opts.pathPrefix.replace(/\/$/, '')}/`;
    if (!url.pathname.startsWith(prefix)) return reject(socket, 404, 'Not Found');
    let raw: string;
    try {
      raw = decodeURIComponent(url.pathname.slice(prefix.length));
    } catch {
      return reject(socket, 400, 'Bad Request');
    }
    const id = ChargerId(raw);
    if (!id.ok) {
      m.rejectedIds.inc();
      return reject(socket, 400, 'Bad Request');
    }
    const offered = (req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (offered.length > 0 && !offered.some(isSubprotocol)) return reject(socket, 400, 'Bad Request');

    const headers: Record<string, string> = {};
    if (req.headers.authorization) headers['authorization'] = req.headers.authorization;
    const upstream = new WebSocket(
      `${opts.upstreamUrl.replace(/\/$/, '')}/${encodeURIComponent(raw)}`,
      offered,
      {
        headers,
        maxPayload,
        perMessageDeflate: false,
        handshakeTimeout: opts.upstreamTimeoutMs ?? 10_000,
      },
    );
    let settled = false;
    const fail = (status: number, text: string) => {
      if (settled) return;
      settled = true;
      m.opened.inc({ outcome: `upstream_${status}` });
      reject(socket, status, text);
      upstream.terminate();
    };
    socket.once('close', () => {
      if (!settled) {
        settled = true;
        upstream.terminate(); // the charger gave up while the CSMS was answering
      }
    });
    upstream.once('unexpected-response', (_r, res) =>
      fail(res.statusCode ?? 502, res.statusMessage ?? 'Bad Gateway'),
    );
    upstream.once('error', () => fail(502, 'Bad Gateway'));
    upstream.once('open', () => {
      if (settled) return;
      settled = true;
      chosen.set(req, upstream.protocol);
      wss.handleUpgrade(req, socket, head, (downstream) => bridge(raw, downstream, upstream, req));
    });
  };

  opts.server.on('upgrade', onUpgrade);

  return {
    connections: () => live.size,
    /**
     * Graceful drain: refuse new upgrades, then close existing connections spread over `spreadMs`
     * with 1012 (service restart), so chargers reconnect to another replica without a storm.
     */
    async drain(spreadMs: number): Promise<void> {
      draining = true;
      const all = [...live.values()];
      const gap = all.length > 0 ? spreadMs / all.length : 0;
      for (const c of all) {
        c.mirror.close(1012, 'Gateway restarting', 'Gateway');
        c.downstream.close(1012, 'Gateway restarting');
        c.upstream.close(1012, 'Gateway restarting');
        if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      }
      // The upgrade listener stays: new attempts get 503 until the process exits.
      wss.close();
    },
  };
};
