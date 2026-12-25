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
export type Domain = 'Vehicle' | 'Charger' | 'Power' | 'Service' | 'Unknown';
/** Who failed for one failed attempt: its latest revision (docs/specs/fault-attribution.md). */
export type Failure = {
  attemptId: string;
  chargerId: string;
  evseId: number;
  failureReason: string;
  startedAt: string;
  decidedAt: string;
  domain: Domain;
  unknownReason: string | null;
  confidence: 'direct' | 'pattern' | 'none';
  mrecCode: string | null;
  mrecUnmappedReason: string | null;
  rule: string;
  nextAction: string;
  policyVersion: string;
  revision: number;
  evidence: number[];
};
export type Attribution = Range & {
  failures: number;
  byDomain: Record<Domain, number>;
  unknownShare: number | null;
  byRule: { rule: string; count: number }[];
};
export type NeviCategory = 'UtilityInterruption' | 'VehicleFault';
export type CountedReason =
  | 'NoFailureCase'
  | 'NotPowerOrVehicle'
  | 'ConflictingAnswers'
  | 'StillOpen'
  | 'NotFollowedByUp'
  | 'AfterAnotherOutage';
/** NEVI port uptime with the outages charger data evidences as excludable (docs/specs/nevi-uptime.md). */
export type Nevi = Range & {
  pack: string;
  thresholdPct: number;
  fleet: {
    ports: number;
    totalMs: number;
    outageMs: number;
    excludedMs: number;
    excludedMsByCategory: Record<NeviCategory, number>;
    uptimePct: number | null;
    uptimeWithExclusionsPct: number | null;
    portsAboveThreshold: number;
    portsAboveThresholdWithExclusions: number;
  };
  exclusions: {
    chargerId: string;
    evseId: number;
    category: NeviCategory;
    from: string;
    to: string;
    ms: number;
    failures: { attemptId: string; rule: string; mrecCode: string | null }[];
  }[];
  counted: Record<CountedReason, number>;
};
export type PaymentKind = 'DoubleHold' | 'ChargedForFailedAttempt' | 'CaptureExceedsHold' | 'StaleHold';
/** Who pays over a range: payment findings by kind, and the money to move (docs/specs/payment-assurance.md). */
export type PaymentSummary = Range & {
  findings: number;
  open: number;
  resolved: number;
  byKind: { kind: PaymentKind; open: number; resolved: number }[];
  atIssue: { currency: string; refundMinor: number; releaseMinor: number }[];
};
/** One card hold that broke a payment rule: its latest revision. Amounts in minor units. */
export type PaymentFinding = {
  findingId: string;
  chargerId: string;
  paymentRef: string;
  kind: PaymentKind;
  status: 'Open' | 'Resolved' | 'Withdrawn';
  currency: string;
  hold: {
    authorisedMinor: number;
    capturedMinor: number;
    releasedMinor: number;
    refundedMinor: number;
    openMinor: number;
  };
  recommendation: { refundMinor: number; releaseMinor: number };
  attempt: {
    attemptId: string | null;
    matchedBy: 'token' | 'evse-time' | 'none';
    status: string | null;
    failureReason: string | null;
    energyWh: number | null;
    evseId: number | null;
    decidedAt: string | null;
  };
  placedAt: string;
  deadline: string;
  policyVersion: string;
  revision: number;
  evidence: { paymentEventIds: string[]; chargerEventSeqs: number[] };
};
export type Port = {
  evseId: number;
  state: 'Up' | 'Down' | 'Offline' | 'Unknown';
  reported: string | null;
  since: string;
};

/** The API understood the request and refused it (4xx), with a reason fit to show a person. */
export class Refused extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(`HTTP ${status}: ${reason}`);
    this.status = status;
    this.reason = reason;
  }
}

const get = async <T>(path: string): Promise<T> => {
  const r = await fetch(`${API}${path}`, { cache: 'no-store' });
  if (r.status >= 400 && r.status < 500) {
    const body = (await r.json().catch(() => null)) as { message?: unknown } | null;
    throw new Refused(r.status, typeof body?.message === 'string' ? body.message : r.statusText);
  }
  if (!r.ok) throw new Error(`${path} → HTTP ${r.status}`);
  return (await r.json()) as T;
};
const q = (r: Range) => `from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`;

/** How many open, and how many resolved, findings a charger's page lists. */
export const STANDING_LIMIT = 200;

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
  attribution: (r: Range) => get<Attribution>(`/v1/fleet/attribution?${q(r)}`),
  failureCases: async (r: Range, o: { chargerId?: string; limit?: number } = {}) =>
    (
      await get<{ failures: Failure[] }>(
        `/v1/failures?${q(r)}&limit=${o.limit ?? 1000}${o.chargerId ? `&chargerId=${encodeURIComponent(o.chargerId)}` : ''}`,
      )
    ).failures,
  nevi: (r: Range) => get<Nevi>(`/v1/compliance/nevi?${q(r)}`),
  paymentSummary: (r: Range) => get<PaymentSummary>(`/v1/payments/summary?${q(r)}`),
  paymentFindings: async (
    r: Range,
    o: { chargerId?: string; status?: PaymentFinding['status']; limit?: number } = {},
  ) =>
    (
      await get<{ findings: PaymentFinding[] }>(
        `/v1/payments/findings?${q(r)}&limit=${o.limit ?? 200}${o.chargerId ? `&chargerId=${encodeURIComponent(o.chargerId)}` : ''}${o.status ? `&status=${o.status}` : ''}`,
      )
    ).findings,
  /**
   * A charger's findings that still apply, asked for by status so withdrawn findings never use up
   * the limit and hide an open one.
   */
  standingPaymentFindings: async (r: Range, chargerId: string, limit = STANDING_LIMIT) => {
    const [open, resolved] = await Promise.all([
      api.paymentFindings(r, { chargerId, status: 'Open', limit }),
      api.paymentFindings(r, { chargerId, status: 'Resolved', limit }),
    ]);
    return mergeStanding(open, resolved, limit);
  },
  ports: async (id: string) =>
    (await get<{ ports: Port[] }>(`/v1/chargers/${encodeURIComponent(id)}/ports`)).ports,
};

/** Findings that still apply, newest hold first, as the API orders them. */
export type Standing = {
  readonly findings: readonly PaymentFinding[];
  /** Either list came back full: older findings in the range are not shown. */
  readonly truncated: boolean;
};

const newestFirst = (a: PaymentFinding, b: PaymentFinding): number =>
  a.placedAt === b.placedAt
    ? a.findingId < b.findingId
      ? 1
      : a.findingId > b.findingId
        ? -1
        : 0
    : a.placedAt < b.placedAt
      ? 1
      : -1;

/** The open and resolved lists as one, newest hold first; truncated when either reached the limit. */
export const mergeStanding = (
  open: readonly PaymentFinding[],
  resolved: readonly PaymentFinding[],
  limit: number,
): Standing => ({
  findings: [...open, ...resolved].sort(newestFirst),
  truncated: open.length >= limit || resolved.length >= limit,
});

/** A YYYY-MM-DD that names a real calendar day. Date.parse alone rolls 2026-02-31 over to March. */
const isRealDay = (day: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const t = Date.parse(day);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day;
};

/** The range a page will show, and why it differs from the one asked for (null when it doesn't). */
export type Shown = { range: Range; notice: string | null };

/**
 * The page's range from its query string. A missing or empty bound comes from the scenario window
 * the API reports; a bound that isn't a real day, or a range that ends before it starts, falls back
 * to the whole window and says why.
 */
export const rangeFrom = (sp: Record<string, string | string[] | undefined>, fallback: Range): Shown => {
  const from = sp['from'] || fallback.from;
  const to = sp['to'] || fallback.to;
  if (typeof from !== 'string' || typeof to !== 'string' || !isRealDay(from) || !isRealDay(to)) {
    return { range: fallback, notice: 'dates must be real days (YYYY-MM-DD)' };
  }
  if (from >= to) return { range: fallback, notice: '“to” must be after “from”' };
  return { range: { from, to }, notice: null };
};

/**
 * Promise.all that waits for every request before failing, and fails with an outage in preference
 * to a refusal. Promise.all rejects with whichever error comes first, so a fast 400 could hide a
 * slower 5xx and let the page fall back over an outage.
 */
export const settleAll = async <T extends readonly unknown[]>(
  requests: readonly [...{ [K in keyof T]: Promise<T[K]> }],
): Promise<T> => {
  const settled = await Promise.allSettled(requests);
  const errors = settled.flatMap((s) => (s.status === 'rejected' ? [s.reason as unknown] : []));
  if (errors.length > 0) throw errors.find((e) => !(e instanceof Refused)) ?? errors[0];
  return settled.map((s) => (s as PromiseFulfilledResult<unknown>).value) as unknown as T;
};

/** A part of a page the rest doesn't depend on: when it fails, the page says so and shows the rest. */
export type Optional<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

/**
 * Wraps a request a page can do without. By default a refused range (HTTP 400) is still thrown: every
 * request shares the range, so the page's range fallback handles it. A part whose route can refuse a
 * range the others accept (the NEVI report's cap on failed attempts) passes `onRefused: 'unavailable'`:
 * a range every route refuses still falls back through the required requests, and a refusal of this
 * part alone makes only this part unavailable. Anything else (a route this API doesn't have, a failed
 * read, no answer) makes only this part unavailable.
 */
export const optional = async <T>(
  request: Promise<T>,
  o: { readonly onRefused?: 'fallback' | 'unavailable' } = {},
): Promise<Optional<T>> => {
  try {
    return { ok: true, value: await request };
  } catch (e) {
    if (e instanceof Refused && e.status === 400 && o.onRefused !== 'unavailable') throw e;
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
};

/**
 * Loads a page's data for the range it asked for. If the API refuses that range (longer than it
 * allows, say), the page shows the scenario window instead and says why, rather than failing.
 * Load several requests with settleAll, so an outage is never mistaken for a refusal.
 */
export const loadShown = async <T>(
  asked: Shown,
  fallback: Range,
  load: (r: Range) => Promise<T>,
): Promise<Shown & { data: T }> => {
  try {
    return { ...asked, data: await load(asked.range) };
  } catch (e) {
    const isFallback = asked.range.from === fallback.from && asked.range.to === fallback.to;
    if (!(e instanceof Refused) || isFallback) throw e;
    return { range: fallback, notice: e.reason, data: await load(fallback) };
  }
};
