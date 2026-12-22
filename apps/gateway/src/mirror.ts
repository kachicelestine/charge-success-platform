import type { OcppFrameRecordV1 } from '@csp/event-contracts';

/** Where mirrored records go. `offer` must never block; false means the record was not taken. */
export interface MirrorSink {
  offer(record: OcppFrameRecordV1): boolean;
}

type Initiator = 'Charger' | 'Csms' | 'Gateway';

/**
 * The mirror of one charger connection, producing `ocpp.frames.v1` records with a gap-free `seq`.
 *
 * When the sink refuses records (WAL full or failed), their sequence numbers are still consumed
 * and the hole is reported with a MirrorGap record as soon as the sink accepts again, before any
 * later record. Downstream therefore always knows exactly which frames it did not see.
 */
export class ConnectionMirror {
  readonly chargerId: string;
  readonly connectionId: string;
  private readonly sink: MirrorSink;
  private readonly now: () => string;
  private seq = 0;
  private lastMs = Number.NEGATIVE_INFINITY;
  private gap: { from: number; to: number } | null = null;
  private closed = false;

  constructor(opts: { chargerId: string; connectionId: string; sink: MirrorSink; now?: () => string }) {
    this.chargerId = opts.chargerId;
    this.connectionId = opts.connectionId;
    this.sink = opts.sink;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  /** Records still unreported because the sink stayed full until the connection ended. */
  get unreportedGap(): number {
    return this.gap ? this.gap.to - this.gap.from + 1 : 0;
  }

  opened(protocol: string, remoteAddress?: string): void {
    this.emit((common) =>
      remoteAddress === undefined
        ? { ...common, kind: 'ConnectionOpened', protocol }
        : { ...common, kind: 'ConnectionOpened', protocol, remoteAddress },
    );
  }

  frame(direction: 'ChargerToCsms' | 'CsmsToCharger', raw: string): void {
    this.emit((common) => ({ ...common, kind: 'Frame', direction, raw }));
  }

  /** Idempotent: only the first close (whichever side initiated it) is recorded. */
  close(code: number, reason: string, initiator: Initiator): void {
    if (this.closed) return;
    this.closed = true;
    this.emit((common) => ({ ...common, kind: 'ConnectionClosed', code, reason, initiator }));
  }

  private emit(build: (common: Common) => OcppFrameRecordV1): void {
    const at = this.stamp();
    if (this.gap) {
      const record: OcppFrameRecordV1 = {
        ...this.common(this.seq, at),
        kind: 'MirrorGap',
        fromSeq: this.gap.from,
        toSeq: this.gap.to,
        reason: 'GatewayBufferFull',
      };
      if (this.sink.offer(record)) {
        this.seq++;
        this.gap = null;
      }
    }
    const seq = this.seq++;
    if (!this.gap && this.sink.offer(build(this.common(seq, at)))) return;
    this.gap = this.gap ? { from: this.gap.from, to: seq } : { from: seq, to: seq };
  }

  /**
   * The receive time, never earlier than the previous record's. The wall clock can step backwards
   * (NTP, or VM time sync: a 13 ms step was measured in a live run), and a record stamped before
   * its predecessor contradicts `seq`. During a step the time holds still until the clock catches up.
   */
  private stamp(): string {
    const ms = Date.parse(this.now());
    if (ms <= this.lastMs) return new Date(this.lastMs).toISOString();
    this.lastMs = ms;
    return new Date(ms).toISOString();
  }

  private common(seq: number, at: string): Common {
    return { v: 1, chargerId: this.chargerId, connectionId: this.connectionId, seq, at };
  }
}

type Common = { v: 1; chargerId: string; connectionId: string; seq: number; at: string };
