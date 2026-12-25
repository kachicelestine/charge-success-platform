import { describe, expect, it } from 'vitest';
import { InMemoryPaymentsStore } from '../../src/adapters/outbound/in-memory-payments-store.ts';
import { summariseFindingCounts } from '../../src/application/queries/payment-summary.ts';
import { P } from '../support.ts';
import { paymentsStoreContract } from './payments-store.contract.ts';

let offset = 0;
const store = new InMemoryPaymentsStore(P, () => Date.now() + offset);
paymentsStoreContract('in-memory', () => ({
  store,
  outboxCount: async (id) => store.outbox.filter((m) => m.key === id).length,
  // Moves the store's whole clock on: every station ages together, which no test here minds.
  age: async (_id, ms) => {
    offset += ms;
  },
}));

describe('in-memory money totals', () => {
  it('a total past the safe integers is an error, within a group and across groups', async () => {
    const big = new InMemoryPaymentsStore(P);
    const view = (findingId: string, kind: 'StaleHold' | 'DoubleHold', releaseMinor: number) =>
      ({
        findingId,
        chargerId: 'CP-1',
        paymentRef: findingId,
        kind,
        status: 'Open',
        currency: 'GBP',
        placedAt: '2026-03-02T08:00:00.000Z',
        recommendation: { refundMinor: 0, releaseMinor },
      }) as never;
    big.views.set('a', view('a', 'StaleHold', Number.MAX_SAFE_INTEGER));
    big.views.set('b', view('b', 'StaleHold', 2));
    const range = { from: '2026-03-01T00:00:00Z', to: '2026-03-03T00:00:00Z' };
    await expect(big.counts(range)).rejects.toThrow(RangeError);
    big.views.set('b', view('b', 'DoubleHold', 2));
    await expect(big.counts(range).then(summariseFindingCounts)).rejects.toThrow(RangeError);
  });
});
