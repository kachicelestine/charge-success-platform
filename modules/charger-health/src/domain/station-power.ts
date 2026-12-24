import { type ChargerId, Duration, type Instant } from '@csp/shared-kernel';

/**
 * StationPower — one aggregate per station: how much power the station offered in each session,
 * against the most it has offered, and whether back-to-back sessions drained it. Spec:
 * `docs/specs/power-signals.md`.
 *
 * It reads Power.Offered, never the power drawn: a car decides how much it draws, so a car that
 * charges slowly says nothing about the site. A site that offers less and less as sessions follow
 * each other, until it offers nothing, does.
 *
 * Invariants:
 *  - Each charger event is applied at most once (`lastSeq`).
 *  - Every transaction end gets exactly one session summary, with a verdict: even one this station
 *    saw only at its end (`Unknown`). Diagnostics waits for it (power spec §5).
 *  - The reference only grows: it is the most this station has offered.
 *  - A verdict reads only the station's own past: the session and the chain of back-to-back
 *    sessions that ended before it. It never changes once published.
 */
type Base = { readonly seq: number; readonly at: Instant };

/** This aggregate's view of a charger, mapped from `charger-events.v1`. */
export type PowerObservation =
  | (Base & { readonly kind: 'TransactionStarted'; readonly transactionRef: string; readonly evseId: number })
  | (Base & {
      readonly kind: 'Sampled';
      readonly transactionRef: string | null;
      readonly evseId: number;
      readonly offeredW: number | null;
      readonly drawnW: number | null;
    })
  | (Base & {
      readonly kind: 'TransactionEnded';
      readonly transactionRef: string;
      readonly evseId: number | null;
    })
  | (Base & { readonly kind: 'TimeAdvanced' });

/**
 * What the site could give a session:
 *  - `Full`: it offered at least `fullShare` of the reference the whole time;
 *  - `Limited`: it offered less, and nothing says why (cooling, a site cap, a module, a profile);
 *  - `Depleting`: the offer has fallen session over session through a chain of back-to-back
 *    sessions, to at most `depletedShare` of the reference;
 *  - `Exhausted`: a depleting chain reached at most `exhaustedShare`: nothing left to offer;
 *  - `Unknown`: no Power.Offered reading in the session, or no reference yet.
 */
export type SupplyVerdict = 'Full' | 'Limited' | 'Depleting' | 'Exhausted' | 'Unknown';

export type PowerPolicy = {
  readonly version: string;
  /** At least this share of the reference, all session long: `Full`. */
  readonly fullShare: number;
  /** A session that starts within this of the previous one's end continues its chain. */
  readonly chainGapMs: number;
  /** Sessions a falling chain needs, this one included. */
  readonly minChain: number;
  /** A falling chain is depleting once a session's lowest offer is at or below this share... */
  readonly depletedShare: number;
  /** ...and the offer has fallen by at least this share of the reference since the fall began. */
  readonly dropShare: number;
  /** At or below this share, a depleting chain is exhausted. */
  readonly exhaustedShare: number;
  /** A session may offer this share of the reference more than the one before and still be falling. */
  readonly toleranceShare: number;
  /** Chain links kept: enough to judge, bounded so a busy station's state stays small. */
  readonly maxChain: number;
  /** A transaction with no end and no reading for this long is dropped: its charger lost it. */
  readonly openTimeoutMs: number;
};

export const POWER_POLICY_V1: PowerPolicy = {
  version: 'power/v1',
  fullShare: 0.9,
  chainGapMs: Duration.minutes(15),
  minChain: 3,
  depletedShare: 0.5,
  dropShare: 0.25,
  exhaustedShare: 0.1,
  toleranceShare: 0.05,
  maxChain: 10,
  openTimeoutMs: Duration.days(2),
};

/** A transaction still running: what it has been offered and drawn so far. */
export type OpenSession = {
  readonly transactionRef: string;
  readonly evseId: number;
  /** When this station first saw it: its start, or its first reading if the start was missed. */
  readonly firstAt: Instant;
  readonly lastAt: Instant;
  readonly startSeq: number | null;
  readonly offeredSum: number;
  readonly offeredSamples: number;
  readonly drawnSum: number;
  readonly drawnSamples: number;
  readonly lowestOfferedW: number | null;
  /** The reading that set the lowest offer: evidence. */
  readonly lowestSeq: number | null;
};

/** An ended session, as a chain link. */
export type ChainLink = {
  readonly transactionRef: string;
  readonly startedAt: Instant;
  readonly endedAt: Instant;
  readonly lowestOfferedW: number;
  readonly lowestSeq: number;
  readonly endSeq: number;
};

export type StationPower = {
  readonly chargerId: ChargerId;
  readonly version: number;
  readonly lastSeq: number;
  /** The most this station has offered, in W. Null until the first Power.Offered reading. */
  readonly referenceW: number | null;
  readonly open: readonly OpenSession[];
  /** The current chain of back-to-back ended sessions, oldest first. */
  readonly chain: readonly ChainLink[];
  /** Last assigned output-event number: `signals.v1` consumers deduplicate on it. */
  readonly eventCount: number;
};

export type SessionPower = {
  readonly transactionRef: string;
  readonly evseId: number | null;
  readonly startedAt: Instant | null;
  readonly endedAt: Instant;
  readonly supply: SupplyVerdict;
  readonly lowestOfferedW: number | null;
  readonly meanOfferedW: number | null;
  readonly meanDrawnW: number | null;
  readonly referenceW: number | null;
  /** Back-to-back sessions so far, this one included; 0 when it joined no chain. */
  readonly chain: number;
  /** The charger-event seqs the verdict rests on. Never empty: at least the transaction's end. */
  readonly evidence: readonly number[];
  /** The transaction's end: the charger event that decided this summary. */
  readonly sourceSeq: number;
  readonly policyVersion: string;
};

export type PowerEvent = {
  readonly type: 'SessionPowerSummarised';
  readonly seq: number;
  readonly at: Instant;
  readonly session: SessionPower;
};

export type PowerResult = { readonly state: StationPower; readonly events: readonly PowerEvent[] };

export const emptyStationPower = (chargerId: ChargerId): StationPower => ({
  chargerId,
  version: 0,
  lastSeq: 0,
  referenceW: null,
  open: [],
  chain: [],
  eventCount: 0,
});

const openSession = (ref: string, evseId: number, at: Instant, startSeq: number | null): OpenSession => ({
  transactionRef: ref,
  evseId,
  firstAt: at,
  lastAt: at,
  startSeq,
  offeredSum: 0,
  offeredSamples: 0,
  drawnSum: 0,
  drawnSamples: 0,
  lowestOfferedW: null,
  lowestSeq: null,
});

/** Lowest offer first; on a tie, the earlier reading, so the evidence never depends on batching. */
const withSample = (o: OpenSession, s: Extract<PowerObservation, { kind: 'Sampled' }>): OpenSession => {
  const lower = s.offeredW !== null && (o.lowestOfferedW === null || s.offeredW < o.lowestOfferedW);
  return {
    ...o,
    // biome-ignore lint/complexity/useMathMinMax: Math.max would drop the Instant brand.
    lastAt: s.at > o.lastAt ? s.at : o.lastAt,
    offeredSum: o.offeredSum + (s.offeredW ?? 0),
    offeredSamples: o.offeredSamples + (s.offeredW === null ? 0 : 1),
    drawnSum: o.drawnSum + (s.drawnW ?? 0),
    drawnSamples: o.drawnSamples + (s.drawnW === null ? 0 : 1),
    lowestOfferedW: lower ? s.offeredW : o.lowestOfferedW,
    lowestSeq: lower ? s.seq : o.lowestSeq,
  };
};

const sortedSeqs = (seqs: readonly (number | null)[]): number[] =>
  [...new Set(seqs.filter((x): x is number => x !== null))].sort((a, b) => a - b);

/**
 * The verdict for a session that just ended, and the chain after it. `chain` already holds the
 * session as its last link when it joined one.
 */
const judge = (
  ended: ChainLink | null,
  chain: readonly ChainLink[],
  referenceW: number | null,
  p: PowerPolicy,
): { readonly supply: SupplyVerdict; readonly links: readonly ChainLink[] } => {
  if (ended === null || referenceW === null || referenceW <= 0) return { supply: 'Unknown', links: [] };
  // The fall: the longest run of links ending with this session in which each offers no more than
  // the one before (within the tolerance).
  const tolerance = p.toleranceShare * referenceW;
  let first = chain.length - 1;
  while (first > 0) {
    const before = chain[first - 1];
    const after = chain[first];
    if (!before || !after || after.lowestOfferedW > before.lowestOfferedW + tolerance) break;
    first--;
  }
  const fall = chain.slice(first);
  const start = fall[0];
  const low = ended.lowestOfferedW;
  const falling =
    start !== undefined &&
    fall.length >= p.minChain &&
    low <= p.depletedShare * referenceW &&
    start.lowestOfferedW - low >= p.dropShare * referenceW;
  if (falling)
    return { supply: low <= p.exhaustedShare * referenceW ? 'Exhausted' : 'Depleting', links: fall };
  return { supply: low >= p.fullShare * referenceW ? 'Full' : 'Limited', links: [] };
};

const mean = (sum: number, n: number): number | null => (n === 0 ? null : Math.round(sum / n));

/** Folds one observation into the station. Pure. */
export const applyPowerObservation = (
  state: StationPower,
  o: PowerObservation,
  p: PowerPolicy,
): PowerResult => {
  if (o.seq <= state.lastSeq) return { state, events: [] };
  let s: StationPower = { ...state, lastSeq: o.seq };
  // A charger that lost a transaction never ends it: drop what has been silent too long.
  if (s.open.some((x) => o.at - x.lastAt > p.openTimeoutMs))
    s = { ...s, open: s.open.filter((x) => o.at - x.lastAt <= p.openTimeoutMs) };
  const events: PowerEvent[] = [];

  switch (o.kind) {
    case 'TransactionStarted': {
      if (!s.open.some((x) => x.transactionRef === o.transactionRef))
        s = { ...s, open: [...s.open, openSession(o.transactionRef, o.evseId, o.at, o.seq)] };
      break;
    }
    case 'Sampled': {
      if (o.offeredW !== null && (s.referenceW === null || o.offeredW > s.referenceW))
        s = { ...s, referenceW: o.offeredW };
      // A reading belongs to its transaction; one without (2.0.1 MeterValues) to its EVSE's only one.
      const onEvse = s.open.filter((x) => x.evseId === o.evseId);
      const target =
        o.transactionRef !== null
          ? s.open.find((x) => x.transactionRef === o.transactionRef)
          : onEvse.length === 1
            ? onEvse[0]
            : undefined;
      if (target) s = { ...s, open: s.open.map((x) => (x === target ? withSample(x, o) : x)) };
      else if (o.transactionRef !== null)
        s = { ...s, open: [...s.open, withSample(openSession(o.transactionRef, o.evseId, o.at, null), o)] };
      break;
    }
    case 'TransactionEnded': {
      const session = s.open.find((x) => x.transactionRef === o.transactionRef);
      s = { ...s, open: s.open.filter((x) => x !== session) };
      const link: ChainLink | null =
        session && session.lowestOfferedW !== null && session.lowestSeq !== null
          ? {
              transactionRef: o.transactionRef,
              startedAt: session.firstAt,
              endedAt: o.at,
              lowestOfferedW: session.lowestOfferedW,
              lowestSeq: session.lowestSeq,
              endSeq: o.seq,
            }
          : null;
      // A session joins the chain if it started within the gap after the last one ended. One with
      // no reading can't be judged, and breaks the chain: nothing says the offer kept falling. So
      // does one this station never saw: a session ran, at an offer nobody knows.
      const last = s.chain[s.chain.length - 1];
      const chain =
        link === null
          ? []
          : last !== undefined && link.startedAt <= last.endedAt + p.chainGapMs
            ? [...s.chain, link].slice(-p.maxChain)
            : [link];
      s = { ...s, chain };
      const { supply, links } = judge(link, chain, s.referenceW, p);
      const evidence =
        links.length > 0
          ? sortedSeqs(links.flatMap((l) => [l.lowestSeq, l.endSeq]))
          : sortedSeqs([o.seq, session?.lowestSeq ?? null]);
      const seq = s.eventCount + 1;
      events.push({
        type: 'SessionPowerSummarised',
        seq,
        at: o.at,
        session: {
          transactionRef: o.transactionRef,
          evseId: o.evseId ?? session?.evseId ?? null,
          startedAt: session?.firstAt ?? null,
          endedAt: o.at,
          supply,
          lowestOfferedW: session?.lowestOfferedW ?? null,
          meanOfferedW: session ? mean(session.offeredSum, session.offeredSamples) : null,
          meanDrawnW: session ? mean(session.drawnSum, session.drawnSamples) : null,
          referenceW: s.referenceW,
          chain: link === null ? 0 : chain.length,
          evidence,
          sourceSeq: o.seq,
          policyVersion: p.version,
        },
      });
      s = { ...s, eventCount: seq };
      break;
    }
    case 'TimeAdvanced':
      break;
  }
  return { state: s, events };
};
