import type { OcppFrameRecordV1 } from '@csp/event-contracts';
import * as fc from 'fast-check';

/**
 * Real-world delivery chaos on a mirror stream, as fast-check arbitraries:
 *  - replays: after a crash the gateway WAL or a consumer re-delivers an older suffix;
 *  - retransmissions: a charger re-sends a CALL it got no answer for (same messageId and
 *    payload, new gateway seq).
 * Per-charger order of first deliveries is preserved, as Kafka guarantees per key.
 */
export const withReplays = (records: readonly OcppFrameRecordV1[]): fc.Arbitrary<OcppFrameRecordV1[]> =>
  fc
    .array(fc.tuple(fc.nat({ max: Math.max(0, records.length - 1) }), fc.nat({ max: 20 })), { maxLength: 5 })
    .map((cuts) => {
      const at = new Map<number, number>();
      for (const [i, back] of cuts) at.set(i, Math.max(at.get(i) ?? 0, back));
      const out: OcppFrameRecordV1[] = [];
      records.forEach((r, i) => {
        out.push(r);
        const back = at.get(i);
        if (back !== undefined) out.push(...records.slice(Math.max(0, i - back), i + 1));
      });
      return out;
    });

export const withRetransmissions = (
  records: readonly OcppFrameRecordV1[],
): fc.Arbitrary<OcppFrameRecordV1[]> => {
  const candidates = records
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.kind === 'Frame' && r.direction === 'ChargerToCsms' && r.raw.startsWith('[2,'))
    .map(({ i }) => i);
  if (candidates.length === 0) return fc.constant([...records]);
  return fc.subarray(candidates, { maxLength: 5 }).map((picked) => {
    const dup = new Set(picked);
    const shift = new Map<string, number>();
    const out: OcppFrameRecordV1[] = [];
    records.forEach((r, i) => {
      const s = shift.get(r.connectionId) ?? 0;
      out.push({ ...r, seq: r.seq + s });
      if (dup.has(i)) {
        shift.set(r.connectionId, s + 1);
        out.push({ ...r, seq: r.seq + s + 1 });
      }
    });
    return out;
  });
};
