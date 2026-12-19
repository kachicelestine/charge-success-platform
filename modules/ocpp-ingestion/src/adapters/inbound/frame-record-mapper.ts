import type { OcppFrameRecordV1 } from '@csp/event-contracts';
import { parseFrame, versionOf } from '@csp/ocpp-protocol';
import { Instant } from '@csp/shared-kernel';
import type { EvidenceFrame } from '../../application/ports/ingestion-store.ts';
import type { InboundRecord, RpcFrame } from '../../domain/model.ts';

/**
 * Anti-corruption at the byte level: the integration record (`ocpp.frames.v1`) becomes this
 * context's InboundRecord. The OCPP framing is parsed here with the protocol library; no OCPP
 * library type crosses into the domain (the domain's RpcFrame is its own, structurally checked).
 */
export const toEvidenceFrame = (r: OcppFrameRecordV1): EvidenceFrame | null => {
  const at = Instant.parse(r.at);
  if (!at.ok) return null;
  const base = { connectionId: r.connectionId, seq: r.seq, receivedAt: at.value };
  let record: InboundRecord;
  switch (r.kind) {
    case 'Frame': {
      const parsed = parseFrame(r.raw);
      const frame: RpcFrame = parsed.ok ? parsed.value : { type: 'Malformed', reason: parsed.error.reason };
      record = { ...base, kind: 'Frame', direction: r.direction, frame };
      return { record, raw: r.raw };
    }
    case 'ConnectionOpened':
      record = {
        ...base,
        kind: 'ConnectionOpened',
        protocol: versionOf(r.protocol),
        subprotocol: r.protocol,
      };
      return { record, raw: null };
    case 'ConnectionClosed':
      record = { ...base, kind: 'ConnectionClosed', code: r.code, reason: r.reason };
      return { record, raw: null };
    case 'MirrorGap':
      record = { ...base, kind: 'MirrorGap', fromSeq: r.fromSeq, toSeq: r.toSeq };
      return { record, raw: null };
  }
};
