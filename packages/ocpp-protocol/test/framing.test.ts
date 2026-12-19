import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type OcppFrame, parseFrame, serializeFrame } from '../src/index.ts';

const messageId = fc.string({ minLength: 1, maxLength: 36 });
const payload = fc.dictionary(fc.string({ maxLength: 8 }), fc.oneof(fc.string(), fc.integer(), fc.boolean()));
const action = fc.stringMatching(/^[A-Za-z0-9]{1,64}$/);

const frame: fc.Arbitrary<OcppFrame> = fc.oneof(
  fc.record({ type: fc.constant('CALL' as const), messageId, action, payload }),
  fc.record({ type: fc.constant('SEND' as const), messageId, action, payload }),
  fc.record({ type: fc.constant('CALLRESULT' as const), messageId, payload }),
  fc.record({
    type: fc.constantFrom('CALLERROR' as const, 'CALLRESULTERROR' as const),
    messageId,
    errorCode: fc.string({ minLength: 1, maxLength: 30 }),
    errorDescription: fc.string(),
    errorDetails: payload,
  }),
);

describe('parseFrame', () => {
  it('parses the three OCPP-J 1.6/2.0.1 message types', () => {
    expect(
      parseFrame('[2,"19223201","BootNotification",{"chargePointVendor":"V","chargePointModel":"M"}]'),
    ).toEqual({
      ok: true,
      value: {
        type: 'CALL',
        messageId: '19223201',
        action: 'BootNotification',
        payload: { chargePointVendor: 'V', chargePointModel: 'M' },
      },
    });
    expect(parseFrame('[3,"19223201",{"status":"Accepted"}]').ok).toBe(true);
    expect(parseFrame('[4,"19223201","NotImplemented","",{}]').ok).toBe(true);
  });

  it('rejects malformed frames with a reason', () => {
    const reason = (text: string) => {
      const r = parseFrame(text);
      return r.ok ? 'ok' : r.error.reason;
    };
    expect(reason('not json')).toBe('NotJson');
    expect(reason('{"a":1}')).toBe('NotArray');
    expect(reason('[9,"1",{}]')).toBe('UnknownMessageType');
    expect(reason(`[2,"${'x'.repeat(37)}","Heartbeat",{}]`)).toBe('BadMessageId');
    expect(reason('[2,"1","Heart beat",{}]')).toBe('BadAction');
    expect(reason('[2,"1","Heartbeat",[]]')).toBe('BadPayload');
    expect(reason('[3,"1",{},"extra"]')).toBe('WrongArity');
    expect(reason('[4,"1","",""]')).toBe('WrongArity');
    expect(reason('x'.repeat(70_000))).toBe('TooLarge');
  });

  it('is total: never throws on arbitrary input (fuzz)', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.json(),
          fc.jsonValue().map((v) => JSON.stringify(v)),
        ),
        (text: string) => {
          expect(() => parseFrame(text)).not.toThrow();
        },
      ),
      { numRuns: 2_000 },
    );
  });

  it('round-trips every valid frame', async () => {
    await fc.assert(
      fc.property(frame, (f: OcppFrame) => {
        expect(parseFrame(serializeFrame(f))).toEqual({ ok: true, value: f });
      }),
    );
  });
});
