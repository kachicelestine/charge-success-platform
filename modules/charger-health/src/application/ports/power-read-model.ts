import type { SupplyVerdict } from '../../domain/station-power.ts';

/** One session's power summary, as the read model holds it. Times are ISO 8601 (UTC). */
export type SessionPowerView = {
  readonly chargerId: string;
  readonly transactionRef: string;
  readonly evseId: number | null;
  readonly startedAt: string | null;
  readonly endedAt: string;
  readonly supply: SupplyVerdict;
  readonly lowestOfferedW: number | null;
  readonly meanOfferedW: number | null;
  readonly meanDrawnW: number | null;
  readonly referenceW: number | null;
  readonly chain: number;
  readonly evidence: readonly number[];
  readonly sourceSeq: number;
  readonly policyVersion: string;
};

/** Sessions that ended in [from, to), newest first. */
export type SessionPowerFilter = {
  readonly from: string;
  readonly to: string;
  readonly chargerId?: string;
  readonly limit: number;
};

export interface PowerReadModel {
  sessionPower(f: SessionPowerFilter): Promise<readonly SessionPowerView[]>;
}
