import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OcppFrameRecordV1 } from '@csp/event-contracts';
import { createLogger, MetricsRegistry } from '@csp/platform';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { startProxy } from '../src/proxy.ts';

const log = createLogger('test', 'silent');
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

const listen = (server: Server) =>
  new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
const closeServer = (server: Server) => new Promise<void>((r) => server.close(() => r()));

/** A minimal CSMS: echoes CALLs as CALLRESULTs, picks ocpp2.0.1 over ocpp1.6, checks Basic auth. */
const startCsms = async () => {
  const server = createServer();
  const seen: { path: string; auth: string | undefined }[] = [];
  const wss = new WebSocketServer({
    server,
    handleProtocols: (p) => (p.has('ocpp2.0.1') ? 'ocpp2.0.1' : p.has('ocpp1.6') ? 'ocpp1.6' : false),
    verifyClient: (info, cb) => {
      seen.push({ path: info.req.url ?? '', auth: info.req.headers.authorization });
      if (info.req.headers.authorization === 'Basic bad') return cb(false, 401, 'Unauthorized');
      cb(true);
    },
  });
  wss.on('connection', (ws) =>
    ws.on('message', (d) => {
      const [, id] = JSON.parse(d.toString());
      ws.send(JSON.stringify([3, id, { currentTime: '2026-01-05T06:00:00.000Z' }]));
    }),
  );
  const port = await listen(server);
  closers.push(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await closeServer(server);
  });
  return { url: `ws://127.0.0.1:${port}/ocpp`, seen, wss };
};

const startGateway = async (upstreamUrl: string) => {
  const server = createServer();
  const records: OcppFrameRecordV1[] = [];
  const proxy = startProxy({
    server,
    upstreamUrl,
    pathPrefix: '/ocpp',
    sink: {
      offer: (r) => {
        records.push(r);
        return true;
      },
    },
    log,
    metrics: new MetricsRegistry('t'),
  });
  const port = await listen(server);
  closers.push(() => closeServer(server));
  return { url: `ws://127.0.0.1:${port}/ocpp`, records, proxy };
};

const open = (url: string, protocols: string[], headers: Record<string, string> = {}) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, protocols, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
const nextMessage = (ws: WebSocket) => new Promise<string>((r) => ws.once('message', (d) => r(d.toString())));
const closed = (ws: WebSocket) => new Promise<number>((r) => ws.once('close', (code) => r(code)));
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('gateway proxy', () => {
  it('relays transparently: upstream picks the subprotocol, auth is forwarded, every frame is mirrored', async () => {
    const csms = await startCsms();
    const gw = await startGateway(csms.url);
    const charger = await open(`${gw.url}/CP-0001`, ['ocpp1.6', 'ocpp2.0.1'], { authorization: 'Basic ok' });
    expect(charger.protocol).toBe('ocpp2.0.1');
    expect(csms.seen[0]).toEqual({ path: '/ocpp/CP-0001', auth: 'Basic ok' });

    const reply = nextMessage(charger);
    charger.send('[2,"m1","Heartbeat",{}]');
    expect(await reply).toBe('[3,"m1",{"currentTime":"2026-01-05T06:00:00.000Z"}]');
    charger.close(1000, 'done');
    await until(() => gw.records.length === 4);

    expect(gw.records.map((r) => [r.seq, r.kind])).toEqual([
      [0, 'ConnectionOpened'],
      [1, 'Frame'],
      [2, 'Frame'],
      [3, 'ConnectionClosed'],
    ]);
    expect(gw.records[0]).toMatchObject({ chargerId: 'CP-0001', protocol: 'ocpp2.0.1' });
    expect(gw.records[1]).toMatchObject({ direction: 'ChargerToCsms', raw: '[2,"m1","Heartbeat",{}]' });
    expect(gw.records[3]).toMatchObject({ code: 1000, reason: 'done', initiator: 'Charger' });
  });

  it('passes the CSMS refusal through and answers 502 when the CSMS is unreachable', async () => {
    const csms = await startCsms();
    const gw = await startGateway(csms.url);
    await expect(open(`${gw.url}/CP-0002`, ['ocpp1.6'], { authorization: 'Basic bad' })).rejects.toThrow(
      'HTTP 401',
    );
    const dead = await startGateway('ws://127.0.0.1:1/ocpp');
    await expect(open(`${dead.url}/CP-0003`, ['ocpp1.6'])).rejects.toThrow('HTTP 502');
    await expect(open(`${gw.url}/bad%20id`, ['ocpp1.6'])).rejects.toThrow('HTTP 400');
    expect(gw.records).toEqual([]);
  });

  it('keeps relaying when the mirror refuses everything (fail-open)', async () => {
    const csms = await startCsms();
    const server = createServer();
    startProxy({
      server,
      upstreamUrl: csms.url,
      pathPrefix: '/ocpp',
      sink: { offer: () => false },
      log,
      metrics: new MetricsRegistry('t'),
    });
    const port = await listen(server);
    closers.push(() => closeServer(server));
    const charger = await open(`ws://127.0.0.1:${port}/ocpp/CP-0004`, ['ocpp1.6']);
    const reply = nextMessage(charger);
    charger.send('[2,"m9","Heartbeat",{}]');
    expect(await reply).toContain('"m9"');
    charger.close();
  });

  it('propagates a CSMS-side close and drains with 1012 so chargers reconnect elsewhere', async () => {
    const csms = await startCsms();
    const gw = await startGateway(csms.url);
    const a = await open(`${gw.url}/CP-0005`, ['ocpp1.6']);
    const aClosed = closed(a);
    for (const c of csms.wss.clients) c.close(4001, 'kicked');
    expect(await aClosed).toBe(4001);

    const b = await open(`${gw.url}/CP-0006`, ['ocpp1.6']);
    const bClosed = closed(b);
    await gw.proxy.drain(0);
    expect(await bClosed).toBe(1012);
    await expect(open(`${gw.url}/CP-0007`, ['ocpp1.6'])).rejects.toThrow();
  });
});
