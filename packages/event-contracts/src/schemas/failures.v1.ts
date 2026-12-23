import { arr, type JsonSchema, lit, nat, nstr, obj, oneOfStr, str, time, union } from './builders.ts';

const domain = oneOfStr(['Vehicle', 'Charger', 'Power', 'Service', 'Unknown']);

const failure = obj({
  attemptId: str,
  chargerId: str,
  evseId: nat,
  failureReason: str,
  startedAt: time,
  decidedAt: time,
  domain,
  unknownReason: nstr,
  confidence: oneOfStr(['direct', 'pattern', 'none']),
  mrec: obj({ code: nstr, unmappedReason: nstr }),
  rule: str,
  nextAction: oneOfStr(
    [
      'CheckAuthorization',
      'CheckSiteSupply',
      'RemoteReset',
      'RemoteResetThenTechnician',
      'ReviewOperatorCommand',
      'NoChargerAction',
      'WatchForRepeats',
    ],
    true,
  ),
  policyVersion: str,
  revision: nat,
  evidence: obj({ chargerEventSeqs: arr(nat) }),
});

const envelope = { id: str, chargerId: str, seq: nat, occurredAt: time };

/** Topic `failures.v1`, key = chargerId. Published by diagnostics (Customer/Supplier with compliance). */
export const FailuresV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/failures.v1.json',
  title: 'failures.v1',
  description:
    'Who failed: one fault domain (or Unknown with a reason) per failed attempt, with its evidence. ' +
    'Every event carries the full failure snapshot; a reclassification appends, never overwrites.',
  ...union([
    obj({ ...envelope, type: lit('FailureClassified'), failure }),
    obj({
      ...envelope,
      type: lit('FailureReclassified'),
      failure,
      previous: obj({ domain, rule: str, revision: nat }),
    }),
  ]),
};
