import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectPacket, publish, publishPacket } from '../src/real-charger/mqtt.ts';

/** Splits a byte stream into MQTT packets: type byte, remaining length, body. */
const packets = (bytes: Buffer): { type: number; body: Buffer }[] => {
  const out: { type: number; body: Buffer }[] = [];
  let i = 0;
  while (i < bytes.length) {
    const type = bytes[i++] ?? 0;
    let length = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = bytes[i++] ?? 0;
      length += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    out.push({ type, body: bytes.subarray(i, i + length) });
    i += length;
  }
  return out;
};
const str = (b: Buffer, at = 0) => b.subarray(at + 2, at + 2 + b.readUInt16BE(at)).toString('utf8');

let server: Server | undefined;
afterEach(() => server?.close());

/**
 * A broker that records every byte it receives and meets CONNECT one way: answers CONNACK with
 * `code`, stays silent, or hangs up.
 */
const broker = async (code = 0, onConnect: 'answer' | 'silent' | 'hang-up' = 'answer') => {
  const received: Buffer[] = [];
  server = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      received.push(chunk);
      if (chunk[0] !== 0x10) return;
      if (onConnect === 'answer') socket.write(Buffer.from([0x20, 0x02, 0x00, code]));
      if (onConnect === 'hang-up') socket.end();
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { port: address.port, received: () => Buffer.concat(received) };
};

describe('the MQTT 3.1.1 publisher the real-charger driver uses', () => {
  it('encodes CONNECT for protocol level 4 with a clean session', () => {
    const [p] = packets(connectPacket('driver', 30));
    expect(p?.type).toBe(0x10);
    expect(str(p?.body ?? Buffer.alloc(0))).toBe('MQTT');
    expect([...(p?.body.subarray(6, 10) ?? [])]).toEqual([0x04, 0x02, 0x00, 30]);
    expect(str(p?.body ?? Buffer.alloc(0), 10)).toBe('driver');
  });

  it('encodes a long PUBLISH with a two-byte remaining length', () => {
    const payload = 'x'.repeat(300);
    const bytes = publishPacket('everest_external/nodered/1/carsim/error', payload);
    expect(bytes[1]).toBeGreaterThan(0x7f); // continuation bit set: 2 length bytes
    const [p] = packets(bytes);
    expect(p?.type).toBe(0x30);
    const topic = str(p?.body ?? Buffer.alloc(0));
    expect(topic).toBe('everest_external/nodered/1/carsim/error');
    expect(p?.body.subarray(2 + topic.length).toString('utf8')).toBe(payload);
  });

  it('connects, waits for CONNACK, publishes in order and disconnects', async () => {
    const b = await broker();
    await publish({ host: '127.0.0.1', port: b.port }, [
      { topic: 'a/b', payload: 'one' },
      { topic: 'c', payload: '{"raise":"true"}' },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    const sent = packets(b.received());
    expect(sent.map((p) => p.type)).toEqual([0x10, 0x30, 0x30, 0xe0]);
    expect(sent.slice(1, 3).map((p) => str(p.body))).toEqual(['a/b', 'c']);
  });

  it('fails when the broker refuses the connection', async () => {
    const b = await broker(5);
    await expect(
      publish({ host: '127.0.0.1', port: b.port }, [{ topic: 't', payload: 'p' }]),
    ).rejects.toThrow('return code 5');
  });

  it('fails, rather than waits forever, when the broker never answers CONNECT', async () => {
    const b = await broker(0, 'silent');
    await expect(
      publish({ host: '127.0.0.1', port: b.port }, [{ topic: 't', payload: 'p' }], { timeoutMs: 200 }),
    ).rejects.toThrow('went quiet for 200 ms');
  });

  it('fails when the broker hangs up before CONNACK', async () => {
    const b = await broker(0, 'hang-up');
    await expect(
      publish({ host: '127.0.0.1', port: b.port }, [{ topic: 't', payload: 'p' }]),
    ).rejects.toThrow('closed the connection before CONNACK');
  });
});
