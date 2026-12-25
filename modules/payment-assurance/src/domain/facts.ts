import type { Instant } from '@csp/shared-kernel';
import type { Currency } from './money.ts';

export type PaymentFactType = 'HoldPlaced' | 'HoldIncreased' | 'Captured' | 'HoldReleased' | 'Refunded';

/**
 * One payment fact from the provider (spec §3). `id` is the provider's event ID, the deduplication
 * key. `evseId` and `tokenHash` come only with `HoldPlaced`; they are null on every other fact.
 */
export type PaymentFact = {
  readonly id: string;
  readonly type: PaymentFactType;
  readonly paymentRef: string;
  readonly at: Instant;
  readonly amountMinor: number;
  readonly currency: Currency;
  readonly evseId: number | null;
  readonly tokenHash: string | null;
};

export type AttemptStatus = 'Open' | 'Succeeded' | 'Failed';

/** What payment-assurance knows of an attempt: its latest snapshot on `attempts.v1`. */
export type KnownAttempt = {
  readonly attemptId: string;
  readonly evseId: number;
  readonly tokenHash: string | null;
  readonly sessionId: string | null;
  readonly startedAt: Instant;
  readonly decidedAt: Instant | null;
  readonly status: AttemptStatus;
  readonly failureReason: string | null;
  readonly energyWh: number;
  /** The attempt's own charger-event seqs: the evidence diagnostics and the dashboard can open. */
  readonly evidence: readonly number[];
};

/** What payment-assurance knows of a session: its latest snapshot on `sessions.v1`. */
export type KnownSession = {
  readonly sessionId: string;
  readonly attemptIds: readonly string[];
  readonly startedAt: Instant;
  readonly endedAt: Instant | null;
  readonly energyWh: number;
};

/** A UTF-16 unit, moved so that surrogates (code points above U+FFFF) sort after U+E000–U+FFFF. */
const inCodePointOrder = (u: number): number => (u < 0xd800 ? u : u < 0xe000 ? u + 0x2000 : u - 0x800);

/**
 * Unicode code-point order, which is UTF-8 byte order: Postgres `COLLATE "C"` on a UTF-8 database,
 * so the in-memory and Postgres stores page the same. Plain `<` compares UTF-16 units, which puts
 * U+10000 before U+E000.
 */
export const byCode = (a: string, b: string): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return inCodePointOrder(x) < inCodePointOrder(y) ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
};
