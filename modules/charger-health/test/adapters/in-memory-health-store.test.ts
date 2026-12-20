import { InMemoryHealthStore } from '../../src/adapters/outbound/in-memory-health-store.ts';
import { healthStoreContract } from './health-store.contract.ts';

const store = new InMemoryHealthStore();
healthStoreContract('in-memory', () => ({ store }));
