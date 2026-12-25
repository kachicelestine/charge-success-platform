import { AttemptsV1 } from './attempts.v1.ts';
import type { JsonSchema } from './builders.ts';
import { ChargerEventsV1 } from './charger-events.v1.ts';
import { FailuresV1 } from './failures.v1.ts';
import { OcppFramesV1 } from './ocpp-frames.v1.ts';
import { PaymentEventsV1 } from './payment-events.v1.ts';
import { PaymentFindingsV1 } from './payment-findings.v1.ts';
import { SessionsV1 } from './sessions.v1.ts';
import { SignalsV1 } from './signals.v1.ts';
import { StatusObservationsV1 } from './status-observations.v1.ts';

/** Topic name → schema. Topic names are the contract; a breaking change means a new `.v2` topic. */
export const TOPICS = {
  'ocpp.frames.v1': OcppFramesV1,
  'charger-events.v1': ChargerEventsV1,
  'attempts.v1': AttemptsV1,
  'sessions.v1': SessionsV1,
  'status-observations.v1': StatusObservationsV1,
  'failures.v1': FailuresV1,
  'signals.v1': SignalsV1,
  'payment-events.v1': PaymentEventsV1,
  'payment-findings.v1': PaymentFindingsV1,
} as const satisfies Record<string, JsonSchema>;

export type Topic = keyof typeof TOPICS;

const DAY_MS = 24 * 3_600_000;

/**
 * How long each topic keeps its records, in ms (-1: forever). Whichever deployable creates a topic
 * uses this, so the setting doesn't depend on who starts first. `status-observations.v1` is kept
 * forever (ADR 0019): its consumer only hears about changes, so one that starts late needs every
 * fact from seq 1, and the topic grows by about 10 MB a day.
 */
export const TOPIC_RETENTION_MS = {
  'ocpp.frames.v1': 30 * DAY_MS,
  'charger-events.v1': 30 * DAY_MS,
  'attempts.v1': 30 * DAY_MS,
  'sessions.v1': 30 * DAY_MS,
  'status-observations.v1': -1,
  'failures.v1': 30 * DAY_MS,
  'signals.v1': 30 * DAY_MS,
  'payment-events.v1': 30 * DAY_MS,
  'payment-findings.v1': 30 * DAY_MS,
} as const satisfies Record<Topic, number>;
export type { JsonSchema } from './builders.ts';
export { CHARGER_EVENT_TYPES } from './charger-events.v1.ts';
export { DATA_QUALITY_ISSUE_KINDS, OCPI_EVSE_STATUSES } from './status-observations.v1.ts';
