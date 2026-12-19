/**
 * Deterministic reference CSMS behaviour, shared by the offline simulator and apps/stub-csms so
 * the live and offline runs of a scenario produce the same frames.
 *
 * Token conventions used by scenarios to inject authorization faults:
 *   BLOCKED*  → Blocked     INVALID* → Invalid     EXPIRED* → Expired
 *   NORESP*   → no response (the charger's call times out)
 */
export type CsmsReply = { readonly kind: 'result'; readonly payload: object } | { readonly kind: 'none' };

export const tokenStatus = (token: string): 'Accepted' | 'Blocked' | 'Invalid' | 'Expired' | 'NoResponse' => {
  if (token.startsWith('BLOCKED')) return 'Blocked';
  if (token.startsWith('INVALID')) return 'Invalid';
  if (token.startsWith('EXPIRED')) return 'Expired';
  if (token.startsWith('NORESP')) return 'NoResponse';
  return 'Accepted';
};

const s = (o: object, k: string): string | null => {
  const v = (o as Record<string, unknown>)[k];
  return typeof v === 'string' ? v : null;
};

export class ReferenceCsms {
  private readonly txCounters = new Map<string, number>();

  /** `nowIso` is the CSMS clock: wall time when live, simulated time offline. */
  respond(
    chargerId: string,
    version: '1.6' | '2.0.1' | '2.1',
    action: string,
    payload: object,
    nowIso: string,
  ): CsmsReply {
    const result = (p: object): CsmsReply => ({ kind: 'result', payload: p });
    switch (action) {
      case 'BootNotification':
        return result({ status: 'Accepted', currentTime: nowIso, interval: 3600 });
      case 'Heartbeat':
        return result({ currentTime: nowIso });
      case 'StatusNotification':
      case 'MeterValues':
      case 'NotifyEvent':
      case 'DataTransfer':
        return result(action === 'DataTransfer' ? { status: 'Accepted' } : {});
      case 'Authorize': {
        const token =
          version === '1.6'
            ? s(payload, 'idTag')
            : s((payload as { idToken?: object }).idToken ?? {}, 'idToken');
        const status = tokenStatus(token ?? '');
        if (status === 'NoResponse') return { kind: 'none' };
        return result(version === '1.6' ? { idTagInfo: { status } } : { idTokenInfo: { status } });
      }
      case 'StartTransaction': {
        const n = (this.txCounters.get(chargerId) ?? 0) + 1;
        this.txCounters.set(chargerId, n);
        const status = tokenStatus(s(payload, 'idTag') ?? '');
        return result({
          transactionId: n,
          idTagInfo: { status: status === 'NoResponse' ? 'Invalid' : status },
        });
      }
      case 'StopTransaction':
        return result({ idTagInfo: { status: 'Accepted' } });
      case 'TransactionEvent': {
        const token = s((payload as { idToken?: object }).idToken ?? {}, 'idToken');
        if (token === null) return result({});
        const status = tokenStatus(token);
        return result({ idTokenInfo: { status: status === 'NoResponse' ? 'Invalid' : status } });
      }
      default:
        return result({});
    }
  }
}
