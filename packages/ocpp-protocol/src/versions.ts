/** OCPP-J versions and their WebSocket subprotocol names (OCPP-J spec, section 3). */
export const OCPP_VERSIONS = ['1.6', '2.0.1', '2.1'] as const;
export type OcppVersion = (typeof OCPP_VERSIONS)[number];

export const SUBPROTOCOLS = {
  'ocpp1.6': '1.6',
  'ocpp2.0.1': '2.0.1',
  'ocpp2.1': '2.1',
} as const satisfies Record<string, OcppVersion>;
export type Subprotocol = keyof typeof SUBPROTOCOLS;

export const isSubprotocol = (s: string): s is Subprotocol => Object.hasOwn(SUBPROTOCOLS, s);

export const versionOf = (subprotocol: string): OcppVersion | null =>
  isSubprotocol(subprotocol) ? SUBPROTOCOLS[subprotocol] : null;

export const subprotocolOf = (version: OcppVersion): Subprotocol =>
  version === '1.6' ? 'ocpp1.6' : version === '2.0.1' ? 'ocpp2.0.1' : 'ocpp2.1';
