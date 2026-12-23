import type { CorrectionStatus, TrueUpLeg } from '../correction-workflow';

export interface HistoricalCorrectionRecord {
  correctionId: string;
  reportId: number;
  projectId: string;
  originalCarbonSequestered: string;
  correctedCarbonSequestered: string;
  carbonDelta: string;
  originalBiodiversityScore?: number;
  correctedBiodiversityScore?: number;
  correctionEvidenceHash: string;
  reason: string;
  actorAddress: string;
  submittedAt: string;
  idempotencyKey?: string;
  auditSequence?: number;
  ledgerSequence?: number;
  /** True when at least one true-up leg reached the chain (kept for #461 clients). */
  trueUpSubmitted: boolean;
  /** Applied legs only, in the #461 shape (kept for #461 clients). */
  bondAdjustments?: {
    bondId: number;
    periodIndex: number;
    trueUpAmount: string;
  }[];

  // ── #607 workflow fields (absent on records written before #607) ──────────
  kind?: 'CORRECTION' | 'REVERSAL';
  status?: CorrectionStatus;
  compensateBonds?: boolean;
  legs?: TrueUpLeg[];
  /** On a REVERSAL: the correction it compensates. */
  reverses?: string;
  /** On a reversed CORRECTION: the compensating REVERSAL record. */
  reversedBy?: string;
  updatedAt?: string;
}

export interface HistoricalCorrectionResponse {
  success: boolean;
  correction: HistoricalCorrectionRecord;
  /** True only when every true-up leg is applied (or none was owed). */
  reconciled: boolean;
  message: string;
  /** True when served from the idempotency cache or a no-op retry. */
  replayed?: boolean;
}
