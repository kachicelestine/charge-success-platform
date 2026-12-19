import type { OcppFrameRecordV1 } from '@csp/event-contracts';

/**
 * Produces `ocpp.frames.v1` records exactly as the gateway would: one connection ID per
 * connection, a gap-free `seq` per connection starting at 0 with ConnectionOpened.
 */
export class MirrorRecorder {
  readonly records: OcppFrameRecordV1[] = [];
  private connection = 0;
  private connectionId = '';
  private seq = 0;

  private readonly chargerId: string;
  private readonly subprotocol: string;
  private readonly now: () => number;

  constructor(chargerId: string, subprotocol: string, now: () => number) {
    this.chargerId = chargerId;
    this.subprotocol = subprotocol;
    this.now = now;
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  opened(): void {
    this.connection += 1;
    this.connectionId = `${this.chargerId}~${this.connection}`;
    this.seq = 0;
    this.records.push({
      v: 1,
      chargerId: this.chargerId,
      connectionId: this.connectionId,
      seq: this.seq++,
      at: this.at(),
      kind: 'ConnectionOpened',
      protocol: this.subprotocol,
    });
  }

  closed(code: number, reason: string, initiator: 'Charger' | 'Csms' | 'Gateway'): void {
    this.records.push({
      v: 1,
      chargerId: this.chargerId,
      connectionId: this.connectionId,
      seq: this.seq++,
      at: this.at(),
      kind: 'ConnectionClosed',
      code,
      reason,
      initiator,
    });
  }

  frame(direction: 'ChargerToCsms' | 'CsmsToCharger', raw: string): void {
    this.records.push({
      v: 1,
      chargerId: this.chargerId,
      connectionId: this.connectionId,
      seq: this.seq++,
      at: this.at(),
      kind: 'Frame',
      direction,
      raw,
    });
  }
}
