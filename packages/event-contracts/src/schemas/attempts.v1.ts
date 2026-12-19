import {
  arr,
  bool,
  type JsonSchema,
  lit,
  nat,
  nstr,
  ntime,
  num,
  obj,
  oneOfStr,
  str,
  time,
  union,
} from './builders.ts';

const attempt = obj({
  attemptId: str,
  chargerId: str,
  evseId: nat,
  connectorId: nat,
  startedAt: time,
  trigger: oneOfStr(['PlugIn', 'Authorize', 'RemoteStart', 'TransactionStart'], true),
  first: bool,
  policyVersion: str,
  tokenHash: nstr,
  sessionId: nstr,
  status: oneOfStr(['Open', 'Succeeded', 'Failed']),
  decidedAt: ntime,
  failureReason: nstr,
  energyWh: num,
  chargingDurationMs: nat,
  evidence: obj({ chargerEventSeqs: arr(nat) }),
});

const envelope = { id: str, chargerId: str, seq: nat, occurredAt: time };

/** Topic `attempts.v1`, key = chargerId. Published by charging-sessions (Customer/Supplier with diagnostics). */
export const AttemptsV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/attempts.v1.json',
  title: 'attempts.v1',
  description:
    'Attempt lifecycle facts. Every event carries the full attempt snapshot (event-carried state transfer).',
  ...union([
    obj({ ...envelope, type: lit('AttemptStarted'), attempt }),
    obj({ ...envelope, type: lit('AttemptSucceeded'), attempt }),
    obj({ ...envelope, type: lit('AttemptFailed'), attempt }),
  ]),
};
