import { InMemoryDiagnosisStore } from '../../src/adapters/outbound/in-memory-diagnosis-store.ts';
import { diagnosisStoreContract } from './diagnosis-store.contract.ts';

const store = new InMemoryDiagnosisStore();
diagnosisStoreContract('in-memory', () => ({
  store,
  outboxCount: async (id) => store.outbox.filter((m) => m.key === id).length,
}));
