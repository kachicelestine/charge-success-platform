import type { FaultDomain } from './attribution.ts';

/**
 * ChargeX Minimum Required Error Codes (MREC, Idaho National Laboratory) that this context
 * recognises, and the fault codes OCPP chargers send instead. Spec: `docs/specs/mrec-mapping.md`,
 * which records what was checked against INL's published list and what still is not.
 *
 * `domain` is who a reported code blames, or null when it can be either side (a ground fault can
 * be the car's insulation or the charger's) or nobody (an emergency stop someone pressed). A code
 * that blames nobody never decides an attribution: it makes the answer Unknown.
 */
export type FaultCodeMeaning = { readonly mrec: string | null; readonly domain: FaultDomain | null };

export const MREC_CODES: Readonly<
  Record<string, { readonly name: string; readonly domain: FaultDomain | null }>
> = {
  CX001: { name: 'ConnectorLockFailure', domain: 'Charger' },
  CX002: { name: 'GroundFailure', domain: null },
  CX003: { name: 'HighTemperature', domain: 'Charger' },
  CX005: { name: 'OverVoltage', domain: 'Power' },
  CX006: { name: 'UnderVoltage', domain: 'Power' },
  CX007: { name: 'WeakSignal', domain: null },
  CX008: { name: 'EmergencyStop', domain: null },
  CX009: { name: 'AuthorizationTimeout', domain: null },
  CX010: { name: 'InvalidVehicleMode', domain: null },
  CX013: { name: 'NoInternet', domain: null },
  CX014: { name: 'PilotFault', domain: null },
  CX015: { name: 'PowerLoss', domain: 'Power' },
  CX020: { name: 'PartialInsertion', domain: null },
  CX022: { name: 'ResistanceFault', domain: null },
};

/** OCPP 1.6 `ChargePointErrorCode` values (also sent as a 2.0.1 problem's value), and their MREC code. */
export const OCPP_FAULT_CODES: Readonly<Record<string, FaultCodeMeaning>> = {
  ConnectorLockFailure: { mrec: 'CX001', domain: 'Charger' },
  GroundFailure: { mrec: 'CX002', domain: null },
  HighTemperature: { mrec: 'CX003', domain: 'Charger' },
  OverVoltage: { mrec: 'CX005', domain: 'Power' },
  UnderVoltage: { mrec: 'CX006', domain: 'Power' },
  WeakSignal: { mrec: 'CX007', domain: null },
  EVCommunicationError: { mrec: null, domain: null },
  OverCurrentFailure: { mrec: null, domain: null },
  InternalError: { mrec: null, domain: 'Charger' },
  PowerMeterFailure: { mrec: null, domain: 'Charger' },
  PowerSwitchFailure: { mrec: null, domain: 'Charger' },
  ReaderFailure: { mrec: null, domain: 'Charger' },
  ResetFailure: { mrec: null, domain: 'Charger' },
};

const MREC_PATTERN = /^CX\d{3}$/;

/**
 * What a reported fault means. An MREC code in the vendor or tech code wins over the OCPP code,
 * because it is the more specific of the two. Returns null for a code this table doesn't know.
 */
export const meaningOf = (code: string | null, vendorCode: string | null): FaultCodeMeaning | null => {
  if (vendorCode !== null && MREC_PATTERN.test(vendorCode)) {
    const known = Object.hasOwn(MREC_CODES, vendorCode) ? MREC_CODES[vendorCode] : undefined;
    return { mrec: vendorCode, domain: known ? known.domain : null };
  }
  // Own entries only: a code such as `toString` must not find an inherited property.
  return code !== null && Object.hasOwn(OCPP_FAULT_CODES, code) ? (OCPP_FAULT_CODES[code] ?? null) : null;
};

/** A code OCPP uses for "no fault": not evidence of anything. */
export const isNoFault = (code: string | null): boolean => code === null || code === 'NoError';
