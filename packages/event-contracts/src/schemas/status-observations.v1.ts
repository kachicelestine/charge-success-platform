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

/** OCPI 2.2.1 EVSE `Status`, as the UK Public Charge Point Regulations 2023 make it the data standard. */
export const OCPI_EVSE_STATUSES = [
  'Available',
  'Blocked',
  'Charging',
  'Inoperative',
  'OutOfOrder',
  'Planned',
  'Removed',
  'Reserved',
  'Unknown',
] as const;

export const DATA_QUALITY_ISSUE_KINDS = [
  'NonStandardStatus',
  'NonStandardEnvelope',
  'MissingTimestamp',
  'UnparseableTimestamp',
  'TimestampInFuture',
  'TimestampWentBackwards',
  'StatusChangedWithoutNewTimestamp',
  'DuplicateEvse',
  'MalformedRecord',
] as const;

/** What the operator published: an OCPI status, or a value outside OCPI kept raw and never guessed. */
const status = union([
  obj({ kind: lit('Ocpi'), status: oneOfStr(OCPI_EVSE_STATUSES, true) }),
  obj({ kind: lit('Unrecognised'), raw: str }),
]);

const accessHours = union([
  obj({ kind: lit('Always') }),
  obj({ kind: lit('Weekly'), periods: arr(obj({ weekday: nat, begin: str, end: str })) }),
  obj({ kind: lit('NotPublished') }),
]);

const issue = obj(
  { kind: oneOfStr(DATA_QUALITY_ISSUE_KINDS, true) },
  {
    raw: str,
    detail: str,
    reportedAt: time,
    previous: time,
    from: status,
    to: status,
    ref: str,
    reason: str,
  },
);

const envelope = { id: str, feedId: str, seq: nat, polledAt: time };
const variant = (
  type: string,
  required: Record<string, JsonSchema>,
  optional: Record<string, JsonSchema> = {},
): JsonSchema => obj({ ...envelope, type: lit(type), ...required }, optional);

/**
 * Topic `status-observations.v1`, key = feedId. Published by open-data-ingestion, replayed from the
 * collector's poll log. Unlike every other topic, this one carries real, public data.
 */
export const StatusObservationsV1: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://schemas.csp.dev/status-observations.v1.json',
  title: 'status-observations.v1',
  description:
    'What charging operators publish about their EVSEs as open data (UK: OCPI 2.2.1 Locations under the Public ' +
    'Charge Point Regulations 2023), as facts: a status changed, an EVSE was described or vanished, the data broke ' +
    'a rule, a poll happened. Real public data, not simulated. `seq` is gap-free per feed and `id` is ' +
    '`<feedId>:<seq>`, so a consumer can detect gaps and drop the repeats an at-least-once relay can send. ' +
    'Consumers must ignore unknown `type` values and unknown fields.',
  ...union([
    variant('EvseStatusObserved', { evseKey: str, status, reportedAt: ntime }, { previous: status }),
    variant('EvseDescribed', { evseKey: str, maxPowerKw: nnum, accessHours }),
    variant('EvseVanished', { evseKey: str, lastStatus: status }),
    variant('DataQualityIssueFound', { evseKey: nstr, issue }),
    variant(
      'FeedPolled',
      {
        outcome: oneOfStr(['Complete', 'Partial', 'Failed']),
        failure: nstr,
        durationMs: nat,
        evses: nat,
        changed: nat,
        rejected: nat,
        retryAfterMs: nint,
      },
      { freshness: obj({ medianAgeMinutes: nint, olderThanADay: nat, withoutTimestamp: nat }) },
    ),
  ]),
};
