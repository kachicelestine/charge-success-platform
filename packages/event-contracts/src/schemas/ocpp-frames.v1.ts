import { int, type JsonSchema, lit, nat, obj, oneOfStr, str, time, union } from './builders.ts';

const common = { v: { const: 1 }, chargerId: str, connectionId: str, seq: nat, at: time };

/** Topic `ocpp.frames.v1`, key = chargerId. Written by the gateway, read by ocpp-ingestion. */
export const OcppFramesV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/ocpp-frames.v1.json',
  title: 'ocpp.frames.v1',
  description:
    'One record per mirrored OCPP-J frame or connection event. `seq` is gap-free and monotonic per connection; ' +
    'consumers drop replays with a high-water mark.',
  ...union([
    obj({ ...common, kind: lit('Frame'), direction: oneOfStr(['ChargerToCsms', 'CsmsToCharger']), raw: str }),
    obj({ ...common, kind: lit('ConnectionOpened'), protocol: str }, { remoteAddress: str }),
    obj({
      ...common,
      kind: lit('ConnectionClosed'),
      code: int,
      reason: str,
      initiator: oneOfStr(['Charger', 'Csms', 'Gateway']),
    }),
    obj({ ...common, kind: lit('MirrorGap'), fromSeq: nat, toSeq: nat, reason: str }),
  ]),
};
