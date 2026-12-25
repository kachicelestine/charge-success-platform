import {
  arr,
  type JsonSchema,
  lit,
  nat,
  nint,
  nnum,
  nstr,
  ntime,
  obj,
  oneOfStr,
  str,
  time,
  union,
} from './builders.ts';

const kind = oneOfStr(['DoubleHold', 'ChargedForFailedAttempt', 'CaptureExceedsHold', 'StaleHold'], true);
const status = oneOfStr(['Open', 'Resolved', 'Withdrawn']);

const finding = obj({
  findingId: str,
  chargerId: str,
  paymentRef: str,
  kind,
  status,
  currency: str,
  /** The hold in money, minor units. */
  hold: obj({
    authorisedMinor: nat,
    capturedMinor: nat,
    releasedMinor: nat,
    refundedMinor: nat,
    openMinor: nat,
  }),
  /** What the operator should do now. Both zero once the money is back. */
  recommendation: obj({ refundMinor: nat, releaseMinor: nat }),
  /** The matched attempt, or null for an unmatched hold. */
  attempt: obj({
    attemptId: nstr,
    matchedBy: oneOfStr(['token', 'evse-time', 'none']),
    status: nstr,
    failureReason: nstr,
    energyWh: nnum,
    evseId: nint,
    decidedAt: ntime,
  }),
  placedAt: time,
  deadline: time,
  policyVersion: str,
  revision: nat,
  evidence: obj({ paymentEventIds: arr(str), chargerEventSeqs: arr(nat) }),
});

const envelope = { id: str, chargerId: str, seq: nat, occurredAt: time };

/** Topic `payment-findings.v1`, key = chargerId. Published by payment-assurance. Spec: docs/specs/payment-assurance.md. */
export const PaymentFindingsV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/payment-findings.v1.json',
  title: 'payment-findings.v1',
  description:
    'Was the driver charged right: at most one finding per hold (DoubleHold, ChargedForFailedAttempt, ' +
    'CaptureExceedsHold or StaleHold) with a recommended refund or release and its evidence. Every ' +
    'event carries the full snapshot; a revision appends, never overwrites. The module recommends; it ' +
    'never moves money.',
  ...union([
    obj({ ...envelope, type: lit('PaymentFindingRaised'), finding }),
    obj({
      ...envelope,
      type: lit('PaymentFindingRevised'),
      finding,
      previous: obj({ kind, status, revision: nat }),
    }),
  ]),
};
