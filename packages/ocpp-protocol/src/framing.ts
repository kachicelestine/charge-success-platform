import { err, ok, type Result } from '@csp/shared-kernel';

/**
 * OCPP-J RPC framing. 1.6 and 2.0.1 define CALL (2), CALLRESULT (3) and CALLERROR (4).
 * 2.1 adds CALLRESULTERROR (5) and SEND (6, a CALL that expects no response).
 */
export type Call = {
  readonly type: 'CALL';
  readonly messageId: string;
  readonly action: string;
  readonly payload: unknown;
};
export type CallResult = {
  readonly type: 'CALLRESULT';
  readonly messageId: string;
  readonly payload: unknown;
};
export type CallError = {
  readonly type: 'CALLERROR' | 'CALLRESULTERROR';
  readonly messageId: string;
  readonly errorCode: string;
  readonly errorDescription: string;
  readonly errorDetails: unknown;
};
export type Send = {
  readonly type: 'SEND';
  readonly messageId: string;
  readonly action: string;
  readonly payload: unknown;
};
export type OcppFrame = Call | CallResult | CallError | Send;

export type FrameErrorReason =
  | 'TooLarge'
  | 'NotJson'
  | 'NotArray'
  | 'UnknownMessageType'
  | 'WrongArity'
  | 'BadMessageId'
  | 'BadAction'
  | 'BadPayload'
  | 'BadErrorCode';
export type FrameError = { readonly kind: 'FrameError'; readonly reason: FrameErrorReason };

/** OCPP limits message IDs to 36 characters (a UUID). */
const MAX_MESSAGE_ID = 36;
export const DEFAULT_MAX_FRAME_BYTES = 64 * 1024;

const fail = (reason: FrameErrorReason): Result<never, FrameError> => err({ kind: 'FrameError', reason });
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Parses one WebSocket text frame. Total: never throws, whatever the input
 * (fuzzed in test/framing.test.ts).
 */
export const parseFrame = (
  text: string,
  maxBytes = DEFAULT_MAX_FRAME_BYTES,
): Result<OcppFrame, FrameError> => {
  // String length is a cheap lower bound on UTF-8 size; exact enough for a guard.
  if (text.length > maxBytes) return fail('TooLarge');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return fail('NotJson');
  }
  if (!Array.isArray(json)) return fail('NotArray');
  const [typeId, messageId] = json as unknown[];
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > MAX_MESSAGE_ID) {
    return typeof typeId === 'number' && typeId >= 2 && typeId <= 6
      ? fail('BadMessageId')
      : fail('UnknownMessageType');
  }
  switch (typeId) {
    case 2:
    case 6: {
      if (json.length !== 4) return fail('WrongArity');
      const [, , action, payload] = json as unknown[];
      if (typeof action !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(action)) return fail('BadAction');
      if (!isObject(payload)) return fail('BadPayload');
      return ok({ type: typeId === 2 ? 'CALL' : 'SEND', messageId, action, payload });
    }
    case 3: {
      if (json.length !== 3) return fail('WrongArity');
      const payload: unknown = json[2];
      if (!isObject(payload)) return fail('BadPayload');
      return ok({ type: 'CALLRESULT', messageId, payload });
    }
    case 4:
    case 5: {
      if (json.length !== 5) return fail('WrongArity');
      const [, , errorCode, errorDescription, errorDetails] = json as unknown[];
      if (typeof errorCode !== 'string' || errorCode.length === 0) return fail('BadErrorCode');
      if (typeof errorDescription !== 'string') return fail('BadPayload');
      if (!isObject(errorDetails)) return fail('BadPayload');
      return ok({
        type: typeId === 4 ? 'CALLERROR' : 'CALLRESULTERROR',
        messageId,
        errorCode,
        errorDescription,
        errorDetails,
      });
    }
    default:
      return fail('UnknownMessageType');
  }
};

export const serializeFrame = (frame: OcppFrame): string => {
  switch (frame.type) {
    case 'CALL':
      return JSON.stringify([2, frame.messageId, frame.action, frame.payload]);
    case 'SEND':
      return JSON.stringify([6, frame.messageId, frame.action, frame.payload]);
    case 'CALLRESULT':
      return JSON.stringify([3, frame.messageId, frame.payload]);
    case 'CALLERROR':
    case 'CALLRESULTERROR':
      return JSON.stringify([
        frame.type === 'CALLERROR' ? 4 : 5,
        frame.messageId,
        frame.errorCode,
        frame.errorDescription,
        frame.errorDetails,
      ]);
  }
};

export const call = (messageId: string, action: string, payload: object): string =>
  JSON.stringify([2, messageId, action, payload]);
export const callResult = (messageId: string, payload: object): string =>
  JSON.stringify([3, messageId, payload]);
export const callError = (messageId: string, errorCode: string, description = ''): string =>
  JSON.stringify([4, messageId, errorCode, description, {}]);
