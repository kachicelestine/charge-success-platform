import { connect, type Socket } from 'node:net';

/**
 * Publishes MQTT 3.1.1 messages at QoS 0: all the real-charger driver needs to steer EVerest's
 * simulated car and hardware (ADR 0024). A few dozen lines instead of a client library and its
 * dependency tree: the driver only connects, publishes and disconnects.
 */

const remainingLength = (n: number): number[] => {
  const out: number[] = [];
  let rest = n;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    out.push(byte);
  } while (rest > 0);
  return out;
};

const utf8 = (s: string): Buffer => {
  const bytes = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([bytes.length >> 8, bytes.length & 0xff]), bytes]);
};

const packet = (type: number, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from([type, ...remainingLength(body.length)]), body]);

/** CONNECT with a clean session, protocol level 4 (3.1.1), no credentials. */
export const connectPacket = (clientId: string, keepAliveS = 30): Buffer =>
  packet(
    0x10,
    Buffer.concat([
      utf8('MQTT'),
      Buffer.from([0x04, 0x02, keepAliveS >> 8, keepAliveS & 0xff]),
      utf8(clientId),
    ]),
  );

/** PUBLISH at QoS 0: no packet identifier, no acknowledgement. */
export const publishPacket = (topic: string, payload: string): Buffer =>
  packet(0x30, Buffer.concat([utf8(topic), Buffer.from(payload, 'utf8')]));

export const DISCONNECT = Buffer.from([0xe0, 0x00]);

export type Broker = { readonly host: string; readonly port: number };

/** Waits for CONNACK and fails unless the broker accepted the connection, or if it closes first. */
const connAck = (socket: Socket): Promise<void> =>
  new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const settle = (e?: Error) => {
      socket.off('data', onData);
      socket.off('error', settle);
      socket.off('close', onClose);
      if (e === undefined) resolve();
      else reject(e);
    };
    const onClose = () => settle(new Error('the broker closed the connection before CONNACK'));
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (got.length < 4) return;
      if (got[0] !== 0x20) settle(new Error(`expected CONNACK, got packet type 0x${got[0]?.toString(16)}`));
      else if (got[3] !== 0) settle(new Error(`the broker refused the connection (return code ${got[3]})`));
      else settle();
    };
    socket.on('data', onData);
    socket.once('error', settle);
    socket.once('close', onClose);
  });

/**
 * Connects, publishes each message in order at QoS 0, and disconnects. Fails if the broker goes
 * quiet for `timeoutMs` on the way: a connect or a CONNACK that never comes.
 */
export const publish = async (
  broker: Broker,
  messages: readonly { readonly topic: string; readonly payload: string }[],
  opts: { readonly clientId?: string; readonly timeoutMs?: number } = {},
): Promise<void> => {
  const { clientId = `csp-real-charger-${process.pid}`, timeoutMs = 10_000 } = opts;
  const socket = connect(broker.port, broker.host);
  socket.setTimeout(timeoutMs, () =>
    socket.destroy(new Error(`the broker at ${broker.host}:${broker.port} went quiet for ${timeoutMs} ms`)),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const acked = connAck(socket);
    socket.write(connectPacket(clientId));
    await acked;
    for (const m of messages) socket.write(publishPacket(m.topic, m.payload));
    await new Promise<void>((resolve) => socket.end(DISCONNECT, resolve));
  } finally {
    socket.destroy();
  }
};
