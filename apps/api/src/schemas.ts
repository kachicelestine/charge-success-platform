/** OpenAPI 3.1 / JSON Schema for the API. The route schemas double as request validation. */
const nullableNumber = { type: ['number', 'null'] } as const;
const day = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description: 'UTC day, YYYY-MM-DD',
} as const;

export const rangeQuery = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: { ...day, description: 'First UTC day, inclusive' },
    to: { ...day, description: 'Last UTC day, exclusive' },
  },
} as const;

const counts = {
  type: 'object',
  required: ['firstSucceeded', 'firstFailed', 'succeeded', 'failed', 'open'],
  properties: {
    firstSucceeded: { type: 'integer' },
    firstFailed: { type: 'integer' },
    succeeded: { type: 'integer' },
    failed: { type: 'integer' },
    open: { type: 'integer' },
  },
} as const;

const portTime = {
  type: 'object',
  required: ['upMs', 'downMs', 'offlineMs', 'unknownMs', 'excludedMs'],
  properties: {
    upMs: { type: 'number' },
    downMs: { type: 'number' },
    offlineMs: { type: 'number' },
    unknownMs: { type: 'number' },
    excludedMs: { type: 'number' },
  },
} as const;

const metrics = {
  ftcsr: {
    ...nullableNumber,
    description: 'First-time charge success rate in [0, 1] (docs/specs/metric-ftcsr.md)',
  },
  attemptSuccessRate: { ...nullableNumber, description: 'Decided attempts that succeeded, retries included' },
  uptimePct: {
    ...nullableNumber,
    description: 'Reported port uptime, NEVI formula (docs/specs/nevi-uptime.md)',
  },
} as const;

export const summaryResponse = {
  type: 'object',
  required: ['simulated', 'from', 'to', 'ftcsr', 'attemptSuccessRate', 'uptimePct', 'counts', 'portTime'],
  properties: {
    simulated: { type: 'boolean', description: 'Always true: every figure comes from simulated chargers' },
    from: day,
    to: day,
    ...metrics,
    counts,
    portTime,
  },
} as const;

export const dailyResponse = {
  type: 'object',
  required: ['simulated', 'days'],
  properties: {
    simulated: { type: 'boolean' },
    days: {
      type: 'array',
      items: {
        type: 'object',
        required: ['day', 'ftcsr', 'attemptSuccessRate', 'uptimePct', 'counts'],
        properties: { day, ...metrics, counts },
      },
    },
  },
} as const;

export const chargersResponse = {
  type: 'object',
  required: ['simulated', 'chargers'],
  properties: {
    simulated: { type: 'boolean' },
    chargers: {
      type: 'array',
      items: {
        type: 'object',
        required: ['chargerId', 'ftcsr', 'attemptSuccessRate', 'uptimePct', 'counts'],
        properties: { chargerId: { type: 'string' }, ...metrics, counts },
      },
    },
  },
} as const;

export const attemptsQuery = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: day,
    to: day,
    status: { type: 'string', enum: ['Open', 'Succeeded', 'Failed'] },
    limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
  },
} as const;

export const attemptsResponse = {
  type: 'object',
  required: ['simulated', 'attempts'],
  properties: {
    simulated: { type: 'boolean' },
    attempts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['attemptId', 'chargerId', 'evseId', 'startedAt', 'status', 'first', 'energyWh'],
        properties: {
          attemptId: { type: 'string' },
          chargerId: { type: 'string' },
          evseId: { type: 'integer' },
          connectorId: { type: 'integer' },
          startedAt: { type: 'string', format: 'date-time' },
          trigger: { type: 'string' },
          first: { type: 'boolean' },
          status: { type: 'string', enum: ['Open', 'Succeeded', 'Failed'] },
          decidedAt: { type: ['string', 'null'], format: 'date-time' },
          failureReason: { type: ['string', 'null'] },
          energyWh: { type: 'number' },
          chargingDurationMs: { type: 'number' },
          sessionId: { type: ['string', 'null'] },
          policyVersion: { type: 'string' },
          evidence: {
            type: 'array',
            items: { type: 'integer' },
            description: 'charger-events.v1 seqs that decided it',
          },
        },
      },
    },
  },
} as const;

export const portsResponse = {
  type: 'object',
  required: ['simulated', 'ports'],
  properties: {
    simulated: { type: 'boolean' },
    ports: {
      type: 'array',
      items: {
        type: 'object',
        required: ['chargerId', 'evseId', 'state', 'since'],
        properties: {
          chargerId: { type: 'string' },
          evseId: { type: 'integer' },
          state: { type: 'string', enum: ['Up', 'Down', 'Offline', 'Unknown'] },
          reported: { type: ['string', 'null'] },
          since: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
} as const;

export const metaResponse = {
  type: 'object',
  required: ['simulated', 'notice', 'defaultRange', 'policies'],
  properties: {
    simulated: { type: 'boolean' },
    notice: { type: 'string' },
    defaultRange: { type: 'object', required: ['from', 'to'], properties: { from: day, to: day } },
    policies: { type: 'object', additionalProperties: { type: 'string' } },
  },
} as const;

export const problem = {
  type: 'object',
  properties: { statusCode: { type: 'integer' }, error: { type: 'string' }, message: { type: 'string' } },
} as const;

export const failuresQuery = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: day,
    to: day,
    firstOnly: {
      type: 'boolean',
      default: false,
      description: 'Only failed first attempts (the FTCSR denominator)',
    },
  },
} as const;

export const failuresResponse = {
  type: 'object',
  required: ['simulated', 'reasons'],
  properties: {
    simulated: { type: 'boolean' },
    reasons: {
      type: 'array',
      items: {
        type: 'object',
        required: ['reason', 'count'],
        properties: { reason: { type: 'string' }, count: { type: 'integer' } },
      },
    },
  },
} as const;

const DOMAINS = ['Vehicle', 'Charger', 'Power', 'Service', 'Unknown'] as const;
const domain = {
  type: 'string',
  enum: DOMAINS,
  description: 'Who the failure belongs to, or Unknown with a reason (docs/specs/fault-attribution.md)',
} as const;

export const attributionResponse = {
  type: 'object',
  required: ['simulated', 'from', 'to', 'failures', 'byDomain', 'unknownShare', 'byRule'],
  properties: {
    simulated: { type: 'boolean' },
    from: day,
    to: day,
    failures: { type: 'integer', description: 'Failed attempts that started in the range, latest answers' },
    byDomain: {
      type: 'object',
      required: [...DOMAINS],
      properties: Object.fromEntries(DOMAINS.map((d) => [d, { type: 'integer' }])),
    },
    unknownShare: {
      ...nullableNumber,
      description: 'Share answered Unknown, in [0, 1]; null when nothing failed',
    },
    byRule: {
      type: 'array',
      description: 'Failures per rule that answered them, most frequent first',
      items: {
        type: 'object',
        required: ['rule', 'count'],
        properties: { rule: { type: 'string' }, count: { type: 'integer' } },
      },
    },
  },
} as const;

export const failureCasesQuery = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: { ...day, description: 'First UTC day the attempt started, inclusive' },
    to: { ...day, description: 'Last UTC day, exclusive' },
    chargerId: { type: 'string', maxLength: 48 },
    domain,
    limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
  },
} as const;

export const failureCasesResponse = {
  type: 'object',
  required: ['simulated', 'failures'],
  properties: {
    simulated: { type: 'boolean' },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'attemptId',
          'chargerId',
          'evseId',
          'failureReason',
          'startedAt',
          'decidedAt',
          'domain',
          'unknownReason',
          'confidence',
          'mrecCode',
          'mrecUnmappedReason',
          'rule',
          'nextAction',
          'policyVersion',
          'revision',
          'evidence',
        ],
        properties: {
          attemptId: { type: 'string' },
          chargerId: { type: 'string' },
          evseId: { type: 'integer' },
          failureReason: { type: 'string', description: 'Why charging-sessions decided it failed' },
          startedAt: { type: 'string', format: 'date-time' },
          decidedAt: { type: 'string', format: 'date-time' },
          domain,
          unknownReason: { type: ['string', 'null'], description: 'Why no side could be named' },
          confidence: {
            type: 'string',
            enum: ['direct', 'pattern', 'none'],
            description: 'direct: the charger said so; pattern: inferred across sessions; none: Unknown',
          },
          mrecCode: { type: ['string', 'null'], description: 'ChargeX MREC code, where one applies' },
          mrecUnmappedReason: { type: ['string', 'null'], description: 'Why no MREC code applies' },
          rule: { type: 'string', description: 'The rule that answered, e.g. power.fault-code' },
          nextAction: { type: 'string' },
          policyVersion: { type: 'string', description: 'The attribution policy of this revision' },
          revision: { type: 'integer', minimum: 1, description: 'Reclassification appends a revision' },
          evidence: {
            type: 'array',
            items: { type: 'integer' },
            description: "charger-events.v1 seqs that justify the answer, a supply verdict's chain included",
          },
        },
      },
    },
  },
} as const;

const ms = { type: 'number', description: 'Milliseconds' } as const;
const nullableBool = { type: ['boolean', 'null'] } as const;
const CATEGORIES = ['UtilityInterruption', 'VehicleFault'] as const;
const COUNTED = [
  'NoFailureCase',
  'NotPowerOrVehicle',
  'ConflictingAnswers',
  'StillOpen',
  'NotFollowedByUp',
  'AfterAnotherOutage',
] as const;
const intsOf = (keys: readonly string[]) => ({
  type: 'object',
  required: [...keys],
  properties: Object.fromEntries(keys.map((k) => [k, { type: 'integer' }])),
});

export const neviResponse = {
  type: 'object',
  required: ['simulated', 'from', 'to', 'pack', 'thresholdPct', 'fleet', 'ports', 'exclusions', 'counted'],
  properties: {
    simulated: { type: 'boolean' },
    from: day,
    to: day,
    pack: {
      type: 'string',
      description: 'The rule pack, e.g. us-nevi-680.116@v1 (docs/specs/nevi-uptime.md)',
    },
    thresholdPct: { type: 'number', description: 'Each port must be above this, not at it' },
    fleet: {
      type: 'object',
      required: [
        'ports',
        'totalMs',
        'outageMs',
        'excludedMs',
        'excludedMsByCategory',
        'uptimePct',
        'uptimeWithExclusionsPct',
        'portsAboveThreshold',
        'portsAboveThresholdWithExclusions',
      ],
      properties: {
        ports: { type: 'integer' },
        totalMs: ms,
        outageMs: ms,
        excludedMs: ms,
        excludedMsByCategory: {
          type: 'object',
          required: [...CATEGORIES],
          properties: Object.fromEntries(CATEGORIES.map((c) => [c, ms])),
        },
        uptimePct: { ...nullableNumber, description: 'All ports together, nothing excluded' },
        uptimeWithExclusionsPct: {
          ...nullableNumber,
          description: 'All ports together, evidenced outages excluded',
        },
        portsAboveThreshold: { type: 'integer' },
        portsAboveThresholdWithExclusions: { type: 'integer' },
      },
    },
    ports: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'chargerId',
          'evseId',
          'totalMs',
          'outageMs',
          'excludedMs',
          'uptimePct',
          'uptimeWithExclusionsPct',
          'aboveThreshold',
          'aboveThresholdWithExclusions',
        ],
        properties: {
          chargerId: { type: 'string' },
          evseId: { type: 'integer' },
          totalMs: ms,
          outageMs: ms,
          excludedMs: ms,
          uptimePct: nullableNumber,
          uptimeWithExclusionsPct: nullableNumber,
          aboveThreshold: nullableBool,
          aboveThresholdWithExclusions: nullableBool,
        },
      },
    },
    exclusions: {
      type: 'array',
      description: 'Each excluded outage segment, with the failure cases that evidence it',
      items: {
        type: 'object',
        required: ['chargerId', 'evseId', 'category', 'from', 'to', 'ms', 'segment', 'failures'],
        properties: {
          chargerId: { type: 'string' },
          evseId: { type: 'integer' },
          category: { type: 'string', enum: [...CATEGORIES] },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
          ms,
          segment: {
            type: 'object',
            required: ['state', 'stationWide', 'startedSeq', 'endedSeq'],
            properties: {
              state: { type: 'string', enum: ['Down', 'Offline'] },
              stationWide: { type: 'boolean' },
              startedSeq: { type: 'integer', description: 'charger-events.v1 seq that started the outage' },
              endedSeq: { type: 'integer', description: 'charger-events.v1 seq that ended it' },
            },
          },
          failures: {
            type: 'array',
            items: {
              type: 'object',
              required: ['attemptId', 'rule', 'mrecCode', 'policyVersion', 'revision', 'evidence'],
              properties: {
                attemptId: { type: 'string' },
                rule: { type: 'string' },
                mrecCode: { type: ['string', 'null'] },
                policyVersion: { type: 'string' },
                revision: { type: 'integer' },
                evidence: { type: 'array', items: { type: 'integer' } },
              },
            },
          },
        },
      },
    },
    counted: { ...intsOf(COUNTED), description: 'Outage segments that stay counted, by why' },
  },
} as const;

const FINDING_KINDS = ['DoubleHold', 'ChargedForFailedAttempt', 'CaptureExceedsHold', 'StaleHold'] as const;
const FINDING_STATUSES = ['Open', 'Resolved', 'Withdrawn'] as const;
const findingKind = {
  type: 'string',
  enum: FINDING_KINDS,
  description: 'The payment rule the hold broke (docs/specs/payment-assurance.md §7)',
} as const;
const minor = { type: 'integer', minimum: 0, description: 'Whole minor units of the currency' } as const;
const currency = { type: 'string', pattern: '^[A-Z]{3}$', description: 'ISO 4217 code' } as const;

export const paymentSummaryResponse = {
  type: 'object',
  required: ['simulated', 'from', 'to', 'findings', 'open', 'resolved', 'byKind', 'atIssue'],
  properties: {
    simulated: { type: 'boolean' },
    from: day,
    to: day,
    findings: { type: 'integer', description: 'Findings on holds placed in the range that still apply' },
    open: { type: 'integer', description: 'Findings whose money has not come back yet' },
    resolved: { type: 'integer', description: 'Findings whose money came back after they were raised' },
    byKind: {
      type: 'array',
      description: 'Every finding kind, in precedence order, with its open and resolved counts',
      items: {
        type: 'object',
        required: ['kind', 'open', 'resolved'],
        properties: { kind: findingKind, open: { type: 'integer' }, resolved: { type: 'integer' } },
      },
    },
    atIssue: {
      type: 'array',
      description: 'Money the open findings recommend moving now, per currency',
      items: {
        type: 'object',
        required: ['currency', 'refundMinor', 'releaseMinor'],
        properties: { currency, refundMinor: minor, releaseMinor: minor },
      },
    },
  },
} as const;

export const paymentFindingsQuery = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: { ...day, description: 'First UTC day the hold was placed, inclusive' },
    to: { ...day, description: 'Last UTC day, exclusive' },
    chargerId: { type: 'string', maxLength: 48 },
    kind: findingKind,
    status: { type: 'string', enum: FINDING_STATUSES },
    limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
  },
} as const;

const nullable = (t: string) => ({ type: [t, 'null'] }) as const;

export const paymentFindingsResponse = {
  type: 'object',
  required: ['simulated', 'findings'],
  properties: {
    simulated: { type: 'boolean' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'findingId',
          'chargerId',
          'paymentRef',
          'kind',
          'status',
          'currency',
          'hold',
          'recommendation',
          'attempt',
          'placedAt',
          'deadline',
          'policyVersion',
          'revision',
          'evidence',
        ],
        properties: {
          findingId: { type: 'string', description: 'chargerId/paymentRef: one finding per hold at most' },
          chargerId: { type: 'string' },
          paymentRef: { type: 'string', description: "The provider's opaque reference for the hold" },
          kind: findingKind,
          status: {
            type: 'string',
            enum: FINDING_STATUSES,
            description: 'Open: money to move; Resolved: it came back; Withdrawn: a later fact cleared it',
          },
          currency,
          hold: {
            type: 'object',
            required: ['authorisedMinor', 'capturedMinor', 'releasedMinor', 'refundedMinor', 'openMinor'],
            properties: {
              authorisedMinor: minor,
              capturedMinor: minor,
              releasedMinor: minor,
              refundedMinor: minor,
              openMinor: { ...minor, description: 'Still held on the card' },
            },
          },
          recommendation: {
            type: 'object',
            required: ['refundMinor', 'releaseMinor'],
            description: 'What the operator should do now; both zero once the money is back',
            properties: { refundMinor: minor, releaseMinor: minor },
          },
          attempt: {
            type: 'object',
            required: [
              'attemptId',
              'matchedBy',
              'status',
              'failureReason',
              'energyWh',
              'evseId',
              'decidedAt',
            ],
            description: 'The attempt the hold paid for, and how it was matched',
            properties: {
              attemptId: nullable('string'),
              matchedBy: { type: 'string', enum: ['token', 'evse-time', 'none'] },
              status: nullable('string'),
              failureReason: nullable('string'),
              energyWh: nullable('number'),
              evseId: nullable('integer'),
              decidedAt: { type: ['string', 'null'], format: 'date-time' },
            },
          },
          placedAt: { type: 'string', format: 'date-time' },
          deadline: {
            type: 'string',
            format: 'date-time',
            description: 'When the hold should have been settled',
          },
          policyVersion: { type: 'string', description: 'The payment rules of this revision' },
          revision: { type: 'integer', minimum: 1 },
          evidence: {
            type: 'object',
            required: ['paymentEventIds', 'chargerEventSeqs'],
            properties: {
              paymentEventIds: { type: 'array', items: { type: 'string' } },
              chargerEventSeqs: { type: 'array', items: { type: 'integer' } },
            },
          },
        },
      },
    },
  },
} as const;
