import { call, callResult } from '@csp/ocpp-protocol';
import { ManualClock } from './clock.ts';
import { MirrorRecorder } from './mirror-recorder.ts';
import { ReferenceCsms } from './reference-csms.ts';
import { type ChargerTransport, type SimVersion, VirtualCharger } from './virtual-charger.ts';

/**
 * A charger, a reference CSMS and a mirror recorder wired together in memory: produces the
 * exact `ocpp.frames.v1` stream the gateway would, with no network and no wall clock.
 */
export const offlineCharger = (opts: {
  readonly chargerId: string;
  readonly version: SimVersion;
  readonly start: string | number;
  readonly csms?: ReferenceCsms;
  readonly clock?: ManualClock;
  /** Wraps the recording transport, as a live run wraps its WebSocket (to publish webhooks, say). */
  readonly wrap?: (inner: ChargerTransport) => ChargerTransport;
}) => {
  const clock =
    opts.clock ?? new ManualClock(typeof opts.start === 'string' ? opts.start : (opts.start as never));
  const csms = opts.csms ?? new ReferenceCsms();
  const subprotocol = opts.version === '1.6' ? 'ocpp1.6' : 'ocpp2.0.1';
  const recorder = new MirrorRecorder(opts.chargerId, subprotocol, () => clock.now());
  let csmsMsg = 0;
  const transport: ChargerTransport = {
    open: async () => recorder.opened(),
    close: async (code, reason) => recorder.closed(code, reason, 'Charger'),
    call: async (messageId, action, payload) => {
      recorder.frame('ChargerToCsms', call(messageId, action, payload));
      const reply = csms.respond(
        opts.chargerId,
        opts.version,
        action,
        payload,
        new Date(clock.now()).toISOString(),
      );
      if (reply.kind === 'none') return null;
      recorder.frame('CsmsToCharger', callResult(messageId, reply.payload));
      return reply.payload as Record<string, unknown>;
    },
  };
  const charger = new VirtualCharger(
    opts.chargerId,
    opts.version,
    opts.wrap ? opts.wrap(transport) : transport,
    clock,
  );
  return {
    charger,
    recorder,
    clock,
    /** A CSMS-initiated call (e.g. RemoteStartTransaction) and the charger's answer. */
    csmsCall(action: string, payload: object, answer: object): void {
      csmsMsg += 1;
      const id = `csms-${csmsMsg}`;
      recorder.frame('CsmsToCharger', call(id, action, payload));
      recorder.frame('ChargerToCsms', callResult(id, answer));
    },
  };
};
