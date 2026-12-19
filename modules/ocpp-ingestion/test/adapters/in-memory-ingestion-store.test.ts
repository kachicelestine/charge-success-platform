import { InMemoryIngestionStore } from '../../src/adapters/outbound/in-memory-ingestion-store.ts';
import { ingestionStoreContract } from './ingestion-store.contract.ts';

const store = new InMemoryIngestionStore();
ingestionStoreContract('in-memory', () => ({
  uow: store,
  outboxCount: async (id) => store.outbox.filter((e) => e.chargerId === id).length,
  evidenceCount: async (id) => store.evidence.filter((e) => e.chargerId === id).length,
}));
