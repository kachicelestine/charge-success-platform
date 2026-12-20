import { InMemoryChargingStore } from '../../src/adapters/outbound/in-memory-charging-store.ts';
import { DEFAULT_POLICIES } from '../../src/domain/policies.ts';
import { chargingStoreContract } from './charging-store.contract.ts';

const store = new InMemoryChargingStore(DEFAULT_POLICIES.success.version);
chargingStoreContract('in-memory', () => ({
  store,
  outboxCount: async (id) => store.outbox.filter((m) => m.key === id).length,
}));
