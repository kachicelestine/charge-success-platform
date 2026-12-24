import { InMemoryPowerStore } from '../../src/adapters/outbound/in-memory-power-store.ts';
import { powerStoreContract } from './power-store.contract.ts';

const store = new InMemoryPowerStore();
powerStoreContract('in-memory', () => ({
  store,
  outbox: async (id) => store.outbox.filter((m) => m.key === id),
}));
