import { createHmac } from 'node:crypto';
import type { TokenHasher } from '../../application/ports/token-hasher.ts';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lower case, without padding. Exported for its test vectors only. */
export const base32 = (bytes: Uint8Array): string => {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
};

/**
 * Keyed hash for driver tokens. RFID UIDs are short, so a plain hash could be reversed by
 * enumeration; an HMAC with a secret pepper cannot. Output is truncated to 128 bits. A vehicle
 * ID's pseudonym is an HMAC under the same pepper, of an input with its own domain separator
 * (ADR 0013): a MAC address has 48 bits, of which a vendor prefix fixes 24, so it needs the key
 * as much as a card UID does.
 */
export const hmacTokenHasher = (pepper: string): TokenHasher => {
  if (pepper.length < 16) throw new Error('Token pepper must be at least 16 characters');
  const mac = (input: string) => createHmac('sha256', pepper).update(input).digest();
  return {
    hash: (raw) => `tk_${mac(raw).toString('hex').slice(0, 32)}`,
    pseudonym: (identifier) => base32(mac(identifier)),
  };
};
