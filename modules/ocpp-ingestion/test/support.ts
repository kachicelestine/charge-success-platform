import type { OcppFrameRecordV1 } from '@csp/event-contracts';
import { type ChargerId, fnv1a64, ChargerId as toChargerId, unwrap } from '@csp/shared-kernel';
import { toEvidenceFrame } from '../src/adapters/inbound/frame-record-mapper.ts';
import { acceptRecord, emptyFrameStream, type FrameStream } from '../src/domain/frame-stream.ts';
import type { ChargerEvent, InboundRecord } from '../src/domain/model.ts';
import { DEFAULT_INGESTION_POLICY, type IngestionEvent } from '../src/domain/work.ts';

export const deps = { hashToken: (raw: string) => `h_${fnv1a64(raw)}`, policy: DEFAULT_INGESTION_POLICY };

export const toRecord = (r: OcppFrameRecordV1): InboundRecord => {
  const f = toEvidenceFrame(r);
  if (!f) throw new Error('bad record');
  return f.record;
};

/**
 * A charger seen before, whose clock is already known (skew 0). Example tests about something
 * other than timing start here, so events are not held waiting for a first charger timestamp.
 */
export const knownClock = (chargerId: string): FrameStream => ({
  ...emptyFrameStream(unwrap(toChargerId(chargerId)) as ChargerId),
  skewMs: 0,
});

export const run = (
  chargerId: string,
  records: readonly OcppFrameRecordV1[],
  initial: FrameStream = emptyFrameStream(unwrap(toChargerId(chargerId)) as ChargerId),
) => {
  let stream: FrameStream = initial;
  const events: ChargerEvent[] = [];
  const notes: IngestionEvent[] = [];
  for (const r of records) {
    const out = acceptRecord(stream, toRecord(r), deps);
    stream = out.stream;
    for (const e of out.events) {
      if (e.type === 'ChargerEventNormalised') events.push(e.event);
      else notes.push(e);
    }
  }
  return { events, notes, stream };
};

/** The same records, received `deltaMs` later (or earlier) by the gateway. */
export const shiftReceiveClock = (
  records: readonly OcppFrameRecordV1[],
  deltaMs: number,
): OcppFrameRecordV1[] =>
  records.map((r) => ({ ...r, at: new Date(Date.parse(r.at) + deltaMs).toISOString() }));

/** What downstream consumers depend on; transport details (frame seq, receive time) excluded. */
export const semantic = (events: readonly ChargerEvent[]) =>
  events.map((e) => ({
    seq: e.seq,
    type: e.type,
    occurredAt: e.occurredAt,
    offline: e.offline,
    data: e.data,
  }));
