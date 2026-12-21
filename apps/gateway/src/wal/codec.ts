import { crc32 } from 'node:zlib';

/**
 * One WAL entry on disk:
 *   u32 bodyLength | u32 crc32(body) | body
 *   body = u16 keyLength | key (utf8) | value (utf8)
 * Little-endian. The CRC makes torn or corrupted tails detectable after a crash.
 */
export type WalEntry = { readonly key: string; readonly value: string };

const HEADER = 8;
/** Larger than any legal OCPP frame plus envelope; anything bigger is corruption. */
export const MAX_BODY = 16 * 1024 * 1024;

export const encode = (e: WalEntry): Buffer => {
  const key = Buffer.from(e.key, 'utf8');
  const value = Buffer.from(e.value, 'utf8');
  const bodyLength = 2 + key.length + value.length;
  const out = Buffer.allocUnsafe(HEADER + bodyLength);
  out.writeUInt32LE(bodyLength, 0);
  out.writeUInt16LE(key.length, HEADER);
  key.copy(out, HEADER + 2);
  value.copy(out, HEADER + 2 + key.length);
  out.writeUInt32LE(crc32(out.subarray(HEADER)), 4);
  return out;
};

export type Decoded = {
  readonly entries: WalEntry[];
  /** Bytes consumed by complete, valid entries. */
  readonly consumed: number;
  /** Why decoding stopped before the end of the buffer, if it did. */
  readonly stop: 'end' | 'incomplete' | 'corrupt';
};

/** Decodes complete entries from `buf`, stopping at the first incomplete or corrupt one. */
export const decode = (buf: Buffer, maxEntries = Number.POSITIVE_INFINITY): Decoded => {
  const entries: WalEntry[] = [];
  let at = 0;
  while (entries.length < maxEntries) {
    if (at === buf.length) return { entries, consumed: at, stop: 'end' };
    if (buf.length - at < HEADER) return { entries, consumed: at, stop: 'incomplete' };
    const bodyLength = buf.readUInt32LE(at);
    if (bodyLength < 2 || bodyLength > MAX_BODY) return { entries, consumed: at, stop: 'corrupt' };
    if (buf.length - at - HEADER < bodyLength) return { entries, consumed: at, stop: 'incomplete' };
    const body = buf.subarray(at + HEADER, at + HEADER + bodyLength);
    if (crc32(body) !== buf.readUInt32LE(at + 4)) return { entries, consumed: at, stop: 'corrupt' };
    const keyLength = body.readUInt16LE(0);
    if (2 + keyLength > bodyLength) return { entries, consumed: at, stop: 'corrupt' };
    entries.push({
      key: body.toString('utf8', 2, 2 + keyLength),
      value: body.toString('utf8', 2 + keyLength),
    });
    at += HEADER + bodyLength;
  }
  return { entries, consumed: at, stop: at === buf.length ? 'end' : 'incomplete' };
};
