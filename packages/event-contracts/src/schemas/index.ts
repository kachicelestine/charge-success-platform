import { AttemptsV1 } from './attempts.v1.ts';
import type { JsonSchema } from './builders.ts';
import { ChargerEventsV1 } from './charger-events.v1.ts';
import { OcppFramesV1 } from './ocpp-frames.v1.ts';
import { SessionsV1 } from './sessions.v1.ts';
import { StatusObservationsV1 } from './status-observations.v1.ts';

/** Topic name → schema. Topic names are the contract; a breaking change means a new `.v2` topic. */
export const TOPICS = {
  'ocpp.frames.v1': OcppFramesV1,
  'charger-events.v1': ChargerEventsV1,
  'attempts.v1': AttemptsV1,
  'sessions.v1': SessionsV1,
  'status-observations.v1': StatusObservationsV1,
} as const satisfies Record<string, JsonSchema>;

export type Topic = keyof typeof TOPICS;
export type { JsonSchema } from './builders.ts';
export { CHARGER_EVENT_TYPES } from './charger-events.v1.ts';
export { DATA_QUALITY_ISSUE_KINDS, OCPI_EVSE_STATUSES } from './status-observations.v1.ts';
