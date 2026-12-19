import { arr, type JsonSchema, lit, nat, nstr, ntime, num, obj, str, time, union } from './builders.ts';

const session = obj({
  sessionId: str,
  chargerId: str,
  evseId: nat,
  connectorId: nat,
  transactionRef: str,
  attemptIds: arr(str),
  startedAt: time,
  endedAt: ntime,
  energyWh: num,
  endReason: nstr,
});

const envelope = { id: str, chargerId: str, seq: nat, occurredAt: time };

/** Topic `sessions.v1`, key = chargerId. Published by charging-sessions. */
export const SessionsV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/sessions.v1.json',
  title: 'sessions.v1',
  description: 'Energy-delivery sessions. Delivered energy never decreases; a session ends exactly once.',
  ...union([
    obj({ ...envelope, type: lit('SessionStarted'), session }),
    obj({ ...envelope, type: lit('SessionEnded'), session }),
  ]),
};
