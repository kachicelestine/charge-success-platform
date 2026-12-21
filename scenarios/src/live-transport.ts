import type { ChargerTransport } from '@csp/testing';
import { WebSocket } from 'ws';

const sendable = (code: number) =>
  code === 1000 ||
  (code >= 3000 && code <= 4999) ||
  (code >= 1001 && code <= 1014 && ![1004, 1005, 1006].includes(code));

/**
 * A virtual charger's link to a real CSMS through the gateway: OCPP-J over WebSocket. Timestamps
 * in payloads still come from the simulation clock, so a fortnight replays in minutes while the
 * gateway stamps wall-clock receive times (ingestion estimates the skew, as with real chargers).
 */
export const webSocketTransport = (opts: {
  readonly url: string;
  readonly chargerId: string;
  readonly subprotocol: string;
  /** How long to wait for a CALLRESULT before treating the call as unanswered. */
  readonly replyTimeoutMs: number;
  /** Called with the CALL → CALLRESULT round trip in milliseconds (not for errors or time-outs). */
  readonly onRoundTrip?: (ms: number) => void;
}): ChargerTransport & { readonly sent: () => number; readonly opened: () => number } => {
  let ws: WebSocket | null = null;
  let sent = 0;
  let opened = 0;
  const pending = new Map<string, (payload: Record<string, unknown> | null) => void>();

  const onMessage = (data: WebSocket.RawData) => {
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!Array.isArray(frame)) return;
    const [type, id] = frame as [number, string];
    if (type === 2) {
      ws?.send(JSON.stringify([3, id, {}])); // CSMS-initiated call: accept
      return;
    }
    const resolve = pending.get(id);
    if (!resolve) return;
    pending.delete(id);
    resolve(type === 3 ? ((frame[2] ?? {}) as Record<string, unknown>) : null);
  };

  return {
    sent: () => sent,
    opened: () => opened,
    open: () =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(
          `${opts.url}/${encodeURIComponent(opts.chargerId)}`,
          [opts.subprotocol],
          {
            perMessageDeflate: false,
          },
        );
        socket.once('open', () => {
          opened++;
          ws = socket;
          resolve();
        });
        socket.once('unexpected-response', (_req, res) =>
          reject(new Error(`gateway answered HTTP ${res.statusCode}`)),
        );
        socket.once('error', reject);
        socket.on('message', onMessage);
        socket.on('close', () => {
          for (const r of pending.values()) r(null);
          pending.clear();
        });
      }),
    close: (code, reason) =>
      new Promise<void>((resolve) => {
        const socket = ws;
        ws = null;
        if (!socket || socket.readyState === WebSocket.CLOSED) return resolve();
        socket.once('close', () => resolve());
        if (sendable(code)) socket.close(code, reason);
        else socket.terminate();
      }),
    call: (messageId, action, payload) =>
      new Promise((resolve) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return resolve(null);
        const timer = setTimeout(() => {
          pending.delete(messageId);
          resolve(null);
        }, opts.replyTimeoutMs);
        const sentAt = performance.now();
        pending.set(messageId, (p) => {
          clearTimeout(timer);
          if (p !== null) opts.onRoundTrip?.(performance.now() - sentAt);
          resolve(p);
        });
        ws.send(JSON.stringify([2, messageId, action, payload]));
        sent++;
      }),
  };
};
