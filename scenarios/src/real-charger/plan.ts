/**
 * What the real-charger driver does to EVerest (ADR 0024): sessions for its simulated car, tokens for
 * its RFID reader, and errors for its simulated hardware, all over EVerest's own MQTT interfaces. The
 * expected answers are not here: they live with the verifier (`ground-truth/real-charger.ts`), and
 * nothing that infers or attributes can import them.
 */
export type Step =
  /** Replaces the car's commands and resets it to a fresh car (`execute_charging_session`). */
  | { readonly kind: 'session'; readonly commands: string }
  /** Replaces the car's commands without resetting it: how a running session is cut short. */
  | { readonly kind: 'modify'; readonly commands: string }
  /** An RFID token at the reader. */
  | { readonly kind: 'token'; readonly idToken: string }
  /** Raises or clears an error on the simulated hardware. */
  | { readonly kind: 'fault'; readonly errorType: string; readonly raise: boolean }
  | { readonly kind: 'wait'; readonly ms: number };

export type Scenario = { readonly name: string; readonly steps: readonly Step[] };

/** The token seeded into CitrineOS. A public demo value, not a secret. */
export const ACCEPTED_TOKEN = 'DEADBEEF';
/** Well-formed (CitrineOS accepts only 8 or 14 hex digits for ISO 14443) but never seeded. */
export const UNKNOWN_TOKEN = 'C0FFEE00';

const S = 1_000;
/** IEC 61851 AC charging at 16 A on three phases (about 11 kW), then unplug. */
const charge = (seconds: number) =>
  `sleep 1;iec_wait_pwr_ready;sleep 1;draw_power_regulated 16,3;sleep ${seconds};unplug`;
const wait = (ms: number): Step => ({ kind: 'wait', ms });
const plugIn = (seconds: number, idToken = ACCEPTED_TOKEN): Step[] => [
  { kind: 'session', commands: charge(seconds) },
  wait(3 * S),
  { kind: 'token', idToken },
];
/** An error raised once energy flows, cleared later; the car unplugs when its commands run out. */
const fault = (errorType: string, at: number, clear: number, seconds: number): Step[] => [
  ...plugIn(seconds),
  wait(at * S),
  { kind: 'fault', errorType, raise: true },
  wait((clear - at) * S),
  { kind: 'fault', errorType, raise: false },
  wait((seconds - clear + 15) * S),
];

export const PLAN: readonly Scenario[] = [
  // Long enough to pass the success policy (200 Wh and 2 minutes of charging) with room to spare.
  { name: 'clean', steps: [...plugIn(170), wait(185 * S)] },
  {
    name: 'refused-token',
    steps: [
      ...plugIn(60, UNKNOWN_TOKEN),
      wait(20 * S),
      { kind: 'modify', commands: 'sleep 1;unplug' },
      wait(5 * S),
    ],
  },
  { name: 'under-voltage', steps: fault('MREC6UnderVoltage', 15, 30, 60) },
  { name: 'pilot-fault', steps: fault('MREC14PilotFault', 15, 30, 60) },
  // EVerest derates on high temperature and keeps charging.
  { name: 'over-temperature-derate', steps: fault('MREC3HighTemperature', 20, 60, 170) },
];

const TOPIC = 'everest_external/nodered/1/carsim';
/** The MQTT message a step sends, or null for a wait. */
export const messageOf = (step: Step): { readonly topic: string; readonly payload: string } | null => {
  switch (step.kind) {
    case 'session':
      return { topic: `${TOPIC}/cmd/execute_charging_session`, payload: step.commands };
    case 'modify':
      return { topic: `${TOPIC}/cmd/modify_charging_session`, payload: step.commands };
    case 'token':
      return {
        topic: 'everest_api/dummy_token_provider/cmd/provide',
        payload: JSON.stringify({
          id_token: { value: step.idToken, type: 'ISO14443' },
          authorization_type: 'RFID',
          connectors: [1],
        }),
      };
    case 'fault':
      return {
        topic: `${TOPIC}/error`,
        payload: JSON.stringify({ error_type: step.errorType, raise: step.raise ? 'true' : 'false' }),
      };
    case 'wait':
      return null;
  }
};
