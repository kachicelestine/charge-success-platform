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
  // A tap or a plug-in that never became a transaction. Name only what is missing: "plugged in"
  // is wrong for a tap, and "never charged" is wrong when the connector reported Charging first.
  NoTransaction: 'No transaction reported',
  StoppedBeforeThreshold: 'Stopped before success threshold',
  StationRebooted: 'Station rebooted',
  Unknown: 'Unknown',
};
export const reasonLabel = (r: string | null) => (r === null ? '—' : (REASONS[r] ?? r));
/** Port (EVSE) 0 is the whole station in OCPP 2.0.1: an attempt with no known port, e.g. a card tap. */
export const portLabel = (evseId: number) => (evseId === 0 ? '—' : String(evseId));

/** The fault domains in the order the product names them: the car, the charger, the power, the service. */
export const DOMAINS = ['Vehicle', 'Charger', 'Power', 'Service', 'Unknown'] as const;

/** The "who failed" bars, largest first; none when nothing failed, so the chart shows its empty state. */
export const domainRows = (a: {
  readonly failures: number;
  readonly byDomain: Readonly<Record<(typeof DOMAINS)[number], number>>;
}): { label: string; value: number }[] =>
  a.failures === 0
    ? []
    : DOMAINS.map((d) => ({ label: d, value: a.byDomain[d] })).sort((x, y) => y.value - x.value);
export const ACTIONS: Record<string, string> = {
  CheckAuthorization: 'Check authorization',
  CheckSiteSupply: 'Check the site supply',
  RemoteReset: 'Remote reset',
  RemoteResetThenTechnician: 'Remote reset, then a technician',
  ReviewOperatorCommand: 'Review the operator command',
  NoChargerAction: 'No charger action',
  WatchForRepeats: 'Watch for repeats',
};
export const actionLabel = (a: string) => ACTIONS[a] ?? a;
export const UNKNOWN_REASONS: Record<string, string> = {
  EitherSideCanStop: 'either side can stop like this',
  NoTransactionNoCause: 'no transaction, and nothing says why',
  NoSuspensionDetail: 'nothing says who held energy back',
  FaultWithoutCode: 'a fault without a code',
  UnrecognisedFaultCode: 'an unrecognised fault code',
  FaultCodeEitherSide: 'a fault code that blames either side',
  RebootWithoutReason: 'a restart without a reason',
  ConflictingEvidence: 'conflicting evidence',
  DecisionWindowExpired: 'undecided within the window',
  EvidenceExpired: 'its evidence had expired',
  NoRuleMatched: 'no rule matched',
};
/**
 * One failure's answer in a few words: "Power · CX006", or "Unknown: conflicting evidence". An
 * Unknown keeps its code when it has one: a ground fault names the code but blames neither side.
 */
export const answerLabel = (f: { domain: string; unknownReason: string | null; mrecCode: string | null }) => {
  const who =
    f.domain === 'Unknown'
      ? `Unknown: ${UNKNOWN_REASONS[f.unknownReason ?? ''] ?? f.unknownReason ?? 'no reason given'}`
      : f.domain;
  return f.mrecCode ? `${who} · ${f.mrecCode}` : who;
};

/** Minutes, to one decimal place at most: "889 min", "1.5 min". */
export const minutesLabel = (ms: number) =>
  `${(ms / 60_000).toLocaleString('en-US', { maximumFractionDigits: 1 })} min`;
/** Why an outage stayed counted toward NEVI downtime, in a few words. */
export const COUNTED: Record<string, string> = {
  NoFailureCase: 'No failed attempt under way',
  NotPowerOrVehicle: 'No direct power or vehicle answer',
  ConflictingAnswers: 'Conflicting answers',
  StillOpen: 'Still open',
  NotFollowedByUp: 'Followed by another outage',
  AfterAnotherOutage: 'Continued another outage',
};
/** The "why counted" bars, largest first; none when no outage stayed counted. */
export const countedRows = (counted: Readonly<Record<string, number>>): { label: string; value: number }[] =>
  Object.values(counted).every((n) => n === 0)
    ? []
    : Object.entries(counted)
        .map(([reason, value]) => ({ label: COUNTED[reason] ?? reason, value }))
        .sort((x, y) => y.value - x.value);

/** The payment rules in the order payment-assurance applies them, named for an operator. */
export const PAYMENT_KINDS: Record<string, string> = {
  DoubleHold: 'Card held twice',
  ChargedForFailedAttempt: 'Charged for a failed attempt',
  CaptureExceedsHold: 'Captured more than the hold',
  StaleHold: 'Hold not settled',
};
export const paymentKindLabel = (k: string) => PAYMENT_KINDS[k] ?? k;
/** How a hold was tied to the attempt it paid for. */
export const MATCHED_BY: Record<string, string> = {
  token: 'by card token',
  'evse-time': 'by port and time',
  none: 'no attempt found',
};
export const matchedLabel = (m: string) => MATCHED_BY[m] ?? m;

/**
 * Whole minor units as money: 77300 GBP is "£773.00". The currency's own decimals decide the
 * divisor, so 500 JPY is "JP¥500".
 */
export const money = (minor: number, currency: string): string => {
  const f = new Intl.NumberFormat('en-GB', { style: 'currency', currency });
  return f.format(minor / 10 ** (f.resolvedOptions().maximumFractionDigits ?? 2));
};
/** Every currency's amount, joined: "£773.00", or "£12.00 + €4.50"; a dash when there is none. */
export const moneyList = (amounts: readonly { readonly currency: string; readonly minor: number }[]) =>
  amounts.length === 0 ? '—' : amounts.map((a) => money(a.minor, a.currency)).join(' + ');
/** What an open finding asks the operator to do: "Refund £2.00", "Release £50.00", or both. */
export const recommendationLabel = (r: { refundMinor: number; releaseMinor: number }, currency: string) => {
  const parts = [
    ...(r.refundMinor > 0 ? [`Refund ${money(r.refundMinor, currency)}`] : []),
    ...(r.releaseMinor > 0 ? [`Release ${money(r.releaseMinor, currency)}`] : []),
  ];
  return parts.length === 0 ? 'Nothing to move' : parts.join(', ');
};
/** The open findings by kind, largest first; none when nothing is open, so the chart shows its empty state. */
export const paymentKindRows = (s: {
  readonly open: number;
  readonly byKind: readonly { readonly kind: string; readonly open: number }[];
}): { label: string; value: number }[] =>
  s.open === 0
    ? []
    : s.byKind
        .filter((k) => k.open > 0)
        .map((k) => ({ label: paymentKindLabel(k.kind), value: k.open }))
        .sort((x, y) => y.value - x.value);
