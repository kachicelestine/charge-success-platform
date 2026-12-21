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
