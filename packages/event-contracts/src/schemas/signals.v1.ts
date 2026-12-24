import {
  arr,
  type JsonSchema,
  lit,
  nat,
  nint,
  nnum,
  ntime,
  obj,
  oneOfStr,
  str,
  time,
  union,
} from './builders.ts';

const session = obj({
  transactionRef: str,
  evseId: nint,
  startedAt: ntime,
  endedAt: time,
  supply: oneOfStr(['Full', 'Limited', 'Depleting', 'Exhausted', 'Unknown'], true),
  lowestOfferedW: nnum,
  meanOfferedW: nnum,
  meanDrawnW: nnum,
  referenceW: nnum,
  chain: nat,
  evidence: obj({ chargerEventSeqs: arr(nat) }),
  sourceSeq: nat,
  policyVersion: str,
});

const envelope = { id: str, chargerId: str, seq: nat, occurredAt: time };

/** Topic `signals.v1`, key = chargerId. Published by charger-health (Customer/Supplier with diagnostics). */
export const SignalsV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/signals.v1.json',
  title: 'signals.v1',
  description:
    'What charger-health concluded from what chargers report. SessionPowerSummarised: one per ' +
    'transaction end, with the power the station offered against the most it has offered, and ' +
    'whether back-to-back sessions drained it. Consumers must ignore unknown types and verdicts.',
  ...union([obj({ ...envelope, type: lit('SessionPowerSummarised'), session })]),
};
