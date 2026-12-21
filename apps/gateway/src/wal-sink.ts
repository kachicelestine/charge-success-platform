import type { OcppFrameRecordV1 } from '@csp/event-contracts';
import type { MirrorSink } from './mirror.ts';
import type { Wal } from './wal/wal.ts';

/** The mirror's sink: records go to the WAL keyed by charger, the Kafka partition key. */
export const walSink = (wal: Wal): MirrorSink => ({
  offer: (record: OcppFrameRecordV1) => wal.offer({ key: record.chargerId, value: JSON.stringify(record) }),
});
