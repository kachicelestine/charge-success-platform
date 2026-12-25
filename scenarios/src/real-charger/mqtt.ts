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

/** Waits for CONNACK and fails unless the broker accepted the connection. */
const connAck = (socket: Socket): Promise<void> =>
  new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (got.length < 4) return;
      socket.off('data', onData);
      if (got[0] !== 0x20) reject(new Error(`expected CONNACK, got packet type 0x${got[0]?.toString(16)}`));
      else if (got[3] !== 0) reject(new Error(`the broker refused the connection (return code ${got[3]})`));
      else resolve();
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });

/** Connects, publishes each message in order at QoS 0, and disconnects. */
export const publish = async (
  broker: Broker,
  messages: readonly { readonly topic: string; readonly payload: string }[],
  clientId = `csp-real-charger-${process.pid}`,
): Promise<void> => {
  const socket = connect(broker.port, broker.host);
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
