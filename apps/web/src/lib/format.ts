export const pct = (v: number | null, digits = 1) => (v === null ? '—' : `${(v * 100).toFixed(digits)}%`);
export const pctOf100 = (v: number | null, digits = 1) => (v === null ? '—' : `${v.toFixed(digits)}%`);
export const int = (v: number) => v.toLocaleString('en-US');
/** Percentage points between reported uptime and FTCSR: how much better chargers look than they are. */
export const gapPts = (uptimePct: number | null, ftcsr: number | null) =>
  uptimePct === null || ftcsr === null ? null : uptimePct - ftcsr * 100;
export const dayLabel = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
export const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const REASONS: Record<string, string> = {
  AuthorizationRejected: 'Authorization rejected',
  RemoteStartRejected: 'App start rejected',
  AuthorizationError: 'Authorization error',
  DecisionWindowExpired: 'Undecided within the window',
  AuthorizationTimeout: 'Authorization timed out',
  ConnectorFaulted: 'Connector faulted',
  NoEnergyDelivered: 'No energy delivered',
  // A tap or a plug-in that never became a transaction: "plugged in" would be wrong for a tap.
  NoTransaction: 'Never started charging',
  StoppedBeforeThreshold: 'Stopped before success threshold',
  StationRebooted: 'Station rebooted',
  Unknown: 'Unknown',
};
export const reasonLabel = (r: string | null) => (r === null ? '—' : (REASONS[r] ?? r));
/** Port (EVSE) 0 is the whole station in OCPP 2.0.1: an attempt with no known port, e.g. a card tap. */
export const portLabel = (evseId: number) => (evseId === 0 ? '—' : String(evseId));
