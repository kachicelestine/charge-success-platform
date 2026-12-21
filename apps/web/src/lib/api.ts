/** Typed client for the query API (apps/api). Server-side only: the browser never calls the API. */
const API = process.env['API_URL'] ?? 'http://localhost:10010';

export type Counts = {
  firstSucceeded: number;
  firstFailed: number;
  succeeded: number;
  failed: number;
  open: number;
};
export type Range = { from: string; to: string };
export type Meta = {
  simulated: boolean;
  notice: string;
  defaultRange: Range;
  policies: Record<string, string>;
};
export type Summary = Range & {
  ftcsr: number | null;
  attemptSuccessRate: number | null;
  uptimePct: number | null;
  counts: Counts;
};
export type Day = {
  day: string;
  ftcsr: number | null;
  attemptSuccessRate: number | null;
  uptimePct: number | null;
  counts: Counts;
};
export type ChargerRow = {
  chargerId: string;
  ftcsr: number | null;
  attemptSuccessRate: number | null;
  uptimePct: number | null;
  counts: Counts;
};
export type Attempt = {
  attemptId: string;
  evseId: number;
  startedAt: string;
  trigger: string;
  first: boolean;
  status: 'Open' | 'Succeeded' | 'Failed';
  failureReason: string | null;
  energyWh: number;
  chargingDurationMs: number;
  evidence: number[];
  policyVersion: string;
};
export type Port = {
  evseId: number;
  state: 'Up' | 'Down' | 'Offline' | 'Unknown';
  reported: string | null;
  since: string;
};

const get = async <T>(path: string): Promise<T> => {
  const r = await fetch(`${API}${path}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${path} → HTTP ${r.status}`);
  return (await r.json()) as T;
};
const q = (r: Range) => `from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`;

export const api = {
  meta: () => get<Meta>('/v1/meta'),
  summary: (r: Range) => get<Summary>(`/v1/fleet/summary?${q(r)}`),
  daily: async (r: Range) => (await get<{ days: Day[] }>(`/v1/fleet/daily?${q(r)}`)).days,
  chargers: async (r: Range) => (await get<{ chargers: ChargerRow[] }>(`/v1/chargers?${q(r)}`)).chargers,
  failures: async (r: Range, firstOnly = true) =>
    (
      await get<{ reasons: { reason: string; count: number }[] }>(
        `/v1/fleet/failures?${q(r)}&firstOnly=${firstOnly}`,
      )
    ).reasons,
  attempts: async (id: string, r: Range) =>
    (await get<{ attempts: Attempt[] }>(`/v1/chargers/${encodeURIComponent(id)}/attempts?${q(r)}&limit=200`))
      .attempts,
  ports: async (id: string) =>
    (await get<{ ports: Port[] }>(`/v1/chargers/${encodeURIComponent(id)}/ports`)).ports,
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The page's range from its query string, falling back to the scenario window the API reports. */
export const rangeFrom = (sp: Record<string, string | string[] | undefined>, fallback: Range): Range => {
  const from = typeof sp['from'] === 'string' && DAY.test(sp['from']) ? sp['from'] : fallback.from;
  const to = typeof sp['to'] === 'string' && DAY.test(sp['to']) ? sp['to'] : fallback.to;
  return from < to ? { from, to } : fallback;
};
