import { createHmac } from 'node:crypto';
import type { TokenHasher } from '../../application/ports/token-hasher.ts';

/**
 * Keyed hash for driver tokens. RFID UIDs are short, so a plain hash could be reversed by
 * enumeration; an HMAC with a secret pepper cannot. Output is truncated to 128 bits.
 */
export const hmacTokenHasher = (pepper: string): TokenHasher => {
  if (pepper.length < 16) throw new Error('Token pepper must be at least 16 characters');
  return { hash: (raw) => `tk_${createHmac('sha256', pepper).update(raw).digest('hex').slice(0, 32)}` };
};
