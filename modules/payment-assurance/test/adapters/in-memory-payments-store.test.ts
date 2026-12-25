import { InMemoryPaymentsStore } from '../../src/adapters/outbound/in-memory-payments-store.ts';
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
