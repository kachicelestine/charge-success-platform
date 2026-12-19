import type { ChargerId } from '@csp/shared-kernel';
import type { IngestionEvent } from '../../domain/work.ts';

/** Data-quality facts that are not published as integration events but must be visible (metrics, logs). */
export interface IngestionObserver {
  observe(chargerId: ChargerId, notes: readonly IngestionEvent[]): void;
}

export const silentObserver: IngestionObserver = { observe: () => {} };
