import type { OcppFrameRecordV1 } from '@csp/event-contracts';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { simulatedPseudonym } from '../../src/adapters/outbound/simulated-token-hasher.ts';
import type { InboundRecord } from '../../src/domain/model.ts';
import { redactVehicleIds, vehicleOf } from '../../src/domain/vehicle-id.ts';
import { knownClock, run, toRecord } from '../support.ts';

// Simulated addresses only: the RFC 9542 documentation block (00-00-5E-00-53-00 to FF), and locally
// administered addresses (the Local bit, 0x02 of the first octet, set). No real vendor's prefix.
const DOC = '00005E005301';
const DOC_2 = '00005E005302';
const LOCAL = '02005E005301';

const frame = (raw: string, direction: 'ChargerToCsms' | 'CsmsToCharger' = 'ChargerToCsms') => {
  const r: OcppFrameRecordV1 = {
    v: 1,
    chargerId: 'CP-1',
    connectionId: 'c1',
    seq: 1,
    at: '2026-01-05T08:00:00.000Z',
    kind: 'Frame',
    direction,
    raw,
  };
  return { record: toRecord(r), raw };
};
const redact = (raw: string) => {
  const f = frame(raw);
  return { before: f, after: redactVehicleIds(f.record, f.raw, simulatedPseudonym) };
};
const payloadOf = (record: InboundRecord): unknown =>
  record.kind === 'Frame' && 'payload' in record.frame ? record.frame.payload : undefined;

describe('vehicleOf: what a token says about the car', () => {
  it('reads an Autocharge token: the vendor prefix of a universally administered address', () => {
    const universal = { idType: 'MacAddress', administration: 'Universal', prefix: '00-00-5E' };
    expect(vehicleOf(`VID:${DOC}`)).toEqual(universal);
    expect(vehicleOf('VID:00:00:5E:00:53:01')).toEqual(universal);
    expect(vehicleOf('vid:00-00-5e-00-53-01')).toEqual(universal);
    expect(vehicleOf('VID:00005E0053010203')).toEqual(universal); // eight octets (EUI-64)
  });

  it('keeps no prefix for a locally administered address, or a token that is not an address', () => {
    expect(vehicleOf(`VID:${LOCAL}`)).toEqual({
      idType: 'MacAddress',
      administration: 'Local',
      prefix: null,
    });
    for (const t of ['VID:', 'VID:car-42', 'VID:00005E0053', 'VID:00005E00530102'])
      expect(vehicleOf(t)).toEqual({ idType: 'MacAddress', administration: 'Unknown', prefix: null });
  });

  it('reads a 2.0.1 token of type MacAddress, and nothing else, without the VID: prefix', () => {
    expect(vehicleOf(DOC, 'MacAddress')).toMatchObject({ administration: 'Universal', prefix: '00-00-5E' });
    expect(vehicleOf(DOC, 'ISO14443')).toBeNull();
    expect(vehicleOf(DOC)).toBeNull();
    for (const t of ['TAG-1', 'VIDEO:1', 'VID00005E005301']) expect(vehicleOf(t)).toBeNull();
  });
});

describe('redactVehicleIds: pseudonymised before a frame is stored or read', () => {
  it('replaces an Autocharge token in a 1.6 Authorize, keeping every other byte of the frame', () => {
    const raw = `[2, "a1", "Authorize", {"idTag": "VID:${DOC}"}]`;
    const { after } = redact(raw);
    const token = (payloadOf(after.record) as { idTag: string }).idTag;
    expect(token).toMatch(/^VID:00005E\*[a-z2-7]{9}$/);
    expect(token.length).toBeLessThanOrEqual(20); // still a valid OCPP 1.6 idTag (CiString20)
    expect(after.raw).toBe(`[2, "a1", "Authorize", {"idTag": "${token}"}]`);
    expect(after.raw).not.toContain(DOC);
    expect(vehicleOf(token)).toEqual(vehicleOf(`VID:${DOC}`));
  });

  it('gives one car one pseudonym, however its address is written, and two cars two', () => {
    const tokenOf = (id: string) =>
      (payloadOf(redact(`[2,"a1","Authorize",{"idTag":"${id}"}]`).after.record) as { idTag: string }).idTag;
    expect(tokenOf(`VID:${DOC}`)).toBe(tokenOf('VID:00:00:5e:00:53:01'));
    expect(tokenOf(`VID:${DOC}`)).not.toBe(tokenOf(`VID:${DOC_2}`));
    expect(tokenOf(`VID:${LOCAL}`)).toMatch(/^VID:local\*[a-z2-7]{10}$/);
    expect(tokenOf('VID:car-42')).toMatch(/^VID:other\*[a-z2-7]{10}$/);
  });

  it('is idempotent: a stored frame read back changes no further, so a replay reads what live read', () => {
    const { after } = redact(`[2,"a1","StartTransaction",{"connectorId":1,"idTag":"VID:${LOCAL}"}]`);
    const again = redactVehicleIds(after.record, after.raw, simulatedPseudonym);
    expect(again.record).toBe(after.record);
    expect(again.raw).toBe(after.raw);
    const reread = frame(after.raw as string);
    expect(redactVehicleIds(reread.record, reread.raw, simulatedPseudonym)).toEqual(reread);
  });

  it('replaces the idToken of a 2.0.1 token of type MacAddress, and leaves its type', () => {
    const raw = `[2,"a1","TransactionEvent",{"eventType":"Updated","idToken":{"idToken":"00:00:5E:00:53:01","type":"MacAddress"}}]`;
    const { after } = redact(raw);
    expect((payloadOf(after.record) as { idToken: unknown }).idToken).toEqual({
      idToken: expect.stringMatching(/^00005E\*[a-z2-7]{9}$/),
      type: 'MacAddress',
    });
    expect(after.raw).not.toMatch(/00:00:5E:00:53:01|00005E005301/i);
  });

  it('replaces an address written inside free text, such as an error description', () => {
    const raw = `[4,"a1","SecurityError","unknown car VID:${DOC} at EVSE 1",{"note":"seen VID:00-00-5E-00-53-02"}]`;
    const { after } = redact(raw);
    expect(after.raw).not.toContain(DOC);
    expect(after.raw).not.toContain('00-00-5E-00-53-02');
    expect(after.raw).toMatch(/"unknown car VID:00005E\*[a-z2-7]{9} at EVSE 1"/);
  });

  it('writes the frame out again when an address is hidden by JSON escapes', () => {
    const raw = `[2,"a1","Authorize",{"idTag":"\\u0056ID:${DOC}"}]`;
    const { after } = redact(raw);
    expect(JSON.parse(after.raw as string)[3].idTag).toMatch(/^VID:00005E\*[a-z2-7]{9}$/);
    expect(after.raw).not.toContain(DOC);
  });

  it('keeps a "__proto__" key as data', () => {
    const { after } = redact(`[2,"a1","DataTransfer",{"__proto__":{"x":1},"data":"VID:${DOC}"}]`);
    const payload = payloadOf(after.record) as Record<string, unknown>;
    expect(Object.hasOwn(payload, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
  });

  it('returns the very same objects for a frame with no vehicle ID', () => {
    for (const raw of [
      '[2,"a1","Authorize",{"idTag":"TAG-1"}]',
      '[2,"a1","DataTransfer",{"vendorId":"VID","data":"MacAddress"}]',
      '[2,"a1","Authorize",{"idToken":{"idToken":"\\u0041BC","type":"ISO14443"}}]',
      'not json VID:',
    ]) {
      const { before, after } = redact(raw);
      expect(after.record).toBe(before.record);
      expect(after.raw).toBe(before.raw);
    }
  });

  it('never keeps an address in the stored text, whatever its octets and separators', () => {
    const octet = fc.integer({ min: 0, max: 255 }).map((n) => n.toString(16).padStart(2, '0'));
    fc.assert(
      fc.property(
        fc.array(octet, { minLength: 6, maxLength: 6 }),
        fc.constantFrom('', ':', '-'),
        fc.boolean(),
        (octets, sep, upper) => {
          const address = octets.join(sep);
          const written = upper ? address.toUpperCase() : address;
          const { after } = redact(`[2,"a1","Authorize",{"idTag":"VID:${written}"}]`);
          const hex = octets.join('').toUpperCase();
          const stored = (after.raw as string).toUpperCase().replace(/[:-]/g, '');
          // The vendor prefix may stay; the device part never does.
          expect(stored).not.toContain(hex);
          const again = redactVehicleIds(after.record, after.raw, simulatedPseudonym);
          expect(again.raw).toBe(after.raw);
        },
      ),
    );
  });

  it('refuses a pseudonym port that is not lowercase base32 of 10 characters or more', () => {
    const f = frame(`[2,"a1","Authorize",{"idTag":"VID:${DOC}"}]`);
    expect(() => redactVehicleIds(f.record, f.raw, () => 'ABC')).toThrow(/base32/);
  });
});

describe('a stream saved before vehicle signatures', () => {
  it('resolves an authorization whose pending call has no vehicle field, publishing none', () => {
    const at = Date.parse('2026-01-05T08:00:00.000Z');
    const rec = (
      seq: number,
      direction: 'ChargerToCsms' | 'CsmsToCharger',
      raw: string,
    ): OcppFrameRecordV1 => ({
      v: 1,
      chargerId: 'CP-1',
      connectionId: 'c1',
      seq,
      at: new Date(at + seq).toISOString(),
      kind: 'Frame',
      direction,
      raw,
    });
    const opened: OcppFrameRecordV1 = {
      v: 1,
      chargerId: 'CP-1',
      connectionId: 'c1',
      seq: 0,
      at: new Date(at).toISOString(),
      kind: 'ConnectionOpened',
      protocol: 'ocpp1.6',
    };
    const asked = run(
      'CP-1',
      [opened, rec(1, 'ChargerToCsms', '[2,"a1","Authorize",{"idTag":"TAG-1"}]')],
      knownClock('CP-1'),
    );
    // As a FrameStream saved before ADR 0013 stored it: the pending context has no `vehicle`.
    const saved = {
      ...asked.stream,
      pending: asked.stream.pending.map(({ ctx, ...call }) => {
        const { vehicle: _, ...old } = ctx;
        return { ...call, ctx: old as typeof ctx };
      }),
    };
    const { events } = run(
      'CP-1',
      [rec(2, 'CsmsToCharger', '[3,"a1",{"idTagInfo":{"status":"Accepted"}}]')],
      saved,
    );
    const resolved = events.find((e) => e.type === 'AuthorizationResolved');
    expect(resolved?.data).toEqual({
      evseId: null,
      tokenHash: expect.any(String),
      accepted: true,
      status: 'Accepted',
      via: 'Authorize',
    });
  });
});

describe('a frame that is not JSON', () => {
  it('is never read, but any VID: address in its stored text is replaced', () => {
    const { before, after } = redact(`[2,"a1","Authorize",{"idTag":"VID:${DOC}"}`);
    expect(after.record).toBe(before.record); // Malformed: nothing translates it
    expect(after.raw).not.toContain(DOC);
    expect(after.raw).toMatch(/^\[2,"a1","Authorize",\{"idTag":"VID:00005E\*[a-z2-7]{9}"\}$/);
  });
});
