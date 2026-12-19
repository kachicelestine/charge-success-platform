import type { Brand } from './brand.ts';
import { err, ok, type Result } from './result.ts';

export type ChargerId = Brand<string, 'ChargerId'>;
export type AttemptId = Brand<string, 'AttemptId'>;
export type SessionId = Brand<string, 'SessionId'>;
export type EventId = Brand<string, 'EventId'>;
export type ConnectionId = Brand<string, 'ConnectionId'>;

/** EVSE and connector numbers follow the OCPP 2.0.1 hierarchy. 1.6 connectors are mapped in the ACL. */
export type EvseId = Brand<number, 'EvseId'>;
export type ConnectorId = Brand<number, 'ConnectorId'>;

export type InvalidId = { readonly kind: 'InvalidId'; readonly idType: string; readonly value: unknown };

// OCPP 2.0.1 identity: up to 48 characters from the URL "unreserved" set plus *-_=:+|@.
const CHARGER_ID = /^[A-Za-z0-9*\-_=:+|@.]{1,48}$/;

export const ChargerId = (value: string): Result<ChargerId, InvalidId> =>
  CHARGER_ID.test(value) ? ok(value as ChargerId) : err({ kind: 'InvalidId', idType: 'ChargerId', value });

const nonEmpty =
  <B extends string>(idType: B) =>
  (value: string): Result<Brand<string, B>, InvalidId> =>
    value.length > 0 && value.length <= 128
      ? ok(value as Brand<string, B>)
      : err({ kind: 'InvalidId', idType, value });

export const AttemptId = nonEmpty('AttemptId');
export const SessionId = nonEmpty('SessionId');
export const EventId = nonEmpty('EventId');
export const ConnectionId = nonEmpty('ConnectionId');

const nonNegativeInt =
  <B extends string>(idType: B) =>
  (value: number): Result<Brand<number, B>, InvalidId> =>
    Number.isInteger(value) && value >= 0 && value <= 1_000
      ? ok(value as Brand<number, B>)
      : err({ kind: 'InvalidId', idType, value });

export const EvseId = nonNegativeInt('EvseId');
export const ConnectorId = nonNegativeInt('ConnectorId');
