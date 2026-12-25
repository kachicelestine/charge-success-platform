import type { InboundRecord, RpcFrame, VehicleAdministration, VehicleSignature } from './model.ts';
import { isObj } from './read.ts';

/**
 * Vehicle identifiers in OCPP frames (ADR 0013, docs/specs/vehicle-identification.md).
 *
 * Autocharge sends a car's MAC address as its ID token: "VID:" and the address, in any OCPP
 * version. OCPP 2.0.1 also has an IdToken type for it, `MacAddress`. A MAC address identifies a car,
 * and so its owner. Ingestion pseudonymises it before a frame is stored or read: it keeps the 24-bit
 * vendor prefix when the address is universally administered (RFC 9542 §2.1.1: the Local bit, 0x02
 * of the first octet, is zero) and a keyed hash, never the address. The pseudonym is still a valid
 * OCPP 1.6 idTag (20 characters at most), and it is recognised, so pseudonymising twice changes
 * nothing. A replay of stored evidence therefore reads exactly what the live pipeline read.
 */

/** Port: a keyed, irreversible digest of an identifier, in lowercase base32 (a–z, 2–7), 10 characters or more. */
export type Pseudonym = (identifier: string) => string;

/** The domain separator of the digest: a vehicle's pseudonym never equals any other keyed hash. */
const DOMAIN = 'csp-vehicle-id/v1';
const VID = /^vid:/i;
/** An Autocharge ID inside free text, such as an error description. */
const EMBEDDED = /vid:[0-9a-f]{2}(?:[:-]?[0-9a-f]{2}){5}(?:(?:[:-]?[0-9a-f]{2}){2})?(?![0-9a-f:-])/gi;
const ADDRESS = /^[0-9A-Fa-f]{2}(?:[:-]?[0-9A-Fa-f]{2}){5}(?:(?:[:-]?[0-9A-Fa-f]{2}){2})?$/;
const PSEUDONYMISED = /^(?:([0-9A-F]{6})\*[a-z2-7]{9}|(local|other)\*[a-z2-7]{10})$/;
/** A raw frame that could hold a vehicle ID: the slow path runs only for these. */
const MAYBE = /vid:|macaddress|\\u/i;

/** Six or eight octets as upper-case hex without separators, or null when the value isn't an address. */
const canonical = (value: string): string | null =>
  ADDRESS.test(value) ? value.replace(/[:-]/g, '').toUpperCase() : null;

const isLocal = (hex: string): boolean => (Number.parseInt(hex.slice(0, 2), 16) & 0x02) !== 0;

const prefixOf = (hex: string): string => `${hex.slice(0, 2)}-${hex.slice(2, 4)}-${hex.slice(4, 6)}`;

const digest = (p: Pseudonym, input: string, length: number): string => {
  const d = p(`${DOMAIN}|${input}`);
  if (!/^[a-z2-7]+$/.test(d) || d.length < length)
    throw new Error(`a pseudonym must be lowercase base32 of at least ${length} characters`);
  return d.slice(0, length);
};

/** The pseudonymised address: `AABBCC*` and 9 digest characters, or `local*` or `other*` and 10. */
const pseudonymise = (value: string, p: Pseudonym): string => {
  if (PSEUDONYMISED.test(value)) return value;
  const hex = canonical(value);
  if (hex === null) return `other*${digest(p, `raw:${value}`, 10)}`;
  if (isLocal(hex)) return `local*${digest(p, `mac:${hex}`, 10)}`;
  return `${hex.slice(0, 6)}*${digest(p, `mac:${hex}`, 9)}`;
};

const ofVid = (token: string, p: Pseudonym): string => `VID:${pseudonymise(token.slice(4), p)}`;

/**
 * The signature a token carries: an Autocharge `VID:` token in any field, or a 2.0.1 token of type
 * `MacAddress`. Null when the token isn't a vehicle ID. Reads a pseudonymised token, and a raw one
 * the same way.
 */
export const vehicleOf = (token: string, idTokenType: string | null = null): VehicleSignature | null => {
  let value: string;
  if (VID.test(token)) value = token.slice(4);
  else if (idTokenType === 'MacAddress') value = token;
  else return null;
  const known = PSEUDONYMISED.exec(value);
  const hex = known === null ? canonical(value) : (known[1] ?? null);
  const administration: VehicleAdministration =
    known !== null
      ? known[1] !== undefined
        ? 'Universal'
        : known[2] === 'local'
          ? 'Local'
          : 'Unknown'
      : hex === null
        ? 'Unknown'
        : isLocal(hex)
          ? 'Local'
          : 'Universal';
  return {
    idType: 'MacAddress',
    administration,
    prefix: administration === 'Universal' && hex !== null ? prefixOf(hex) : null,
  };
};

/**
 * Every vehicle ID in a JSON value, pseudonymised: a string that starts with `VID:`, a `VID:` address
 * inside any other string, and the `idToken` of an object whose `type` is `MacAddress`. The same value when there are none. `replaced`
 * maps each ID found to its pseudonym.
 */
const walk = (v: unknown, p: Pseudonym, replaced: Map<string, string>): unknown => {
  if (typeof v === 'string') {
    const r = VID.test(v) ? ofVid(v, p) : v.replace(EMBEDDED, (id) => ofVid(id, p));
    if (r !== v) replaced.set(v, r);
    return r;
  }
  if (Array.isArray(v)) {
    const out = v.map((x) => walk(x, p, replaced));
    return out.some((x, i) => x !== v[i]) ? out : v;
  }
  if (!isObj(v)) return v;
  const mac = v['type'] === 'MacAddress' && typeof v['idToken'] === 'string';
  const entries = Object.entries(v).map(([k, x]): [string, unknown] => {
    if (!mac || k !== 'idToken') return [k, walk(x, p, replaced)];
    const token = x as string;
    const r = VID.test(token) ? ofVid(token, p) : pseudonymise(token, p);
    if (r !== token) replaced.set(token, r);
    return [k, r];
  });
  // fromEntries defines own properties, so a "__proto__" key stays data.
  return entries.some(([k, x]) => x !== v[k]) ? Object.fromEntries(entries) : v;
};

/** Raw frame text with each ID replaced where it appears as a JSON string, keeping every other byte. */
const redactText = (raw: string, replaced: ReadonlyMap<string, string>, p: Pseudonym): string => {
  let text = raw;
  for (const [from, to] of replaced) text = text.split(JSON.stringify(from)).join(JSON.stringify(to));
  // An ID written with escapes isn't found that way: then the frame is written out again.
  const check = new Map<string, string>();
  const parsed: unknown = JSON.parse(text);
  const again = walk(parsed, p, check);
  return check.size === 0 ? text : JSON.stringify(again);
};

const redactRpc = (frame: RpcFrame, p: Pseudonym, replaced: Map<string, string>): RpcFrame => {
  switch (frame.type) {
    case 'CALL':
    case 'SEND': {
      const payload = walk(frame.payload, p, replaced);
      return payload === frame.payload ? frame : { ...frame, payload };
    }
    case 'CALLRESULT': {
      const payload = walk(frame.payload, p, replaced);
      return payload === frame.payload ? frame : { ...frame, payload };
    }
    case 'CALLERROR':
    case 'CALLRESULTERROR': {
      const errorDetails = walk(frame.errorDetails, p, replaced);
      return errorDetails === frame.errorDetails ? frame : { ...frame, errorDetails };
    }
    case 'Malformed':
      return frame;
  }
};

/**
 * A mirrored record and its raw text with every vehicle ID pseudonymised, before either is stored
 * or read. The same objects when there is none. A frame that doesn't parse as JSON is never read, but
 * it is stored: any `VID:` address in its text is replaced all the same.
 */
export const redactVehicleIds = (
  record: InboundRecord,
  raw: string | null,
  p: Pseudonym,
): { readonly record: InboundRecord; readonly raw: string | null } => {
  if (record.kind !== 'Frame' || raw === null || !MAYBE.test(raw)) return { record, raw };
  const replaced = new Map<string, string>();
  const frame = redactRpc(record.frame, p, replaced);
  let text: string;
  try {
    const all = new Map<string, string>();
    walk(JSON.parse(raw), p, all);
    if (all.size === 0)
      return frame === record.frame ? { record, raw } : { record: { ...record, frame }, raw };
    text = redactText(raw, all, p);
  } catch {
    text = raw.replace(EMBEDDED, (id) => ofVid(id, p));
  }
  return { record: frame === record.frame ? record : { ...record, frame }, raw: text };
};
