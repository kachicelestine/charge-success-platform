import { InMemoryStatusTimeStore } from '../../src/adapters/outbound/in-memory-status-time-store.ts';
import { statusTimeStoreContract } from './status-time-store.contract.ts';

statusTimeStoreContract('in-memory', () => ({ store: new InMemoryStatusTimeStore() }));
