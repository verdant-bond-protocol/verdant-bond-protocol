import { Request } from 'express';

export enum KycStatus {
  NONE = 'none',
  PENDING = 'pending',
  VERIFIED = 'verified',
  ACCREDITED = 'accredited',
  EXPIRED = 'expired',
  REJECTED = 'rejected',
}

export type KycStatusSource = 'provider' | 'admin' | 'system' | 'import';

export interface KycEvidenceReference {
  kind: string;
  reference: string;
  contentHash: string;
  provider?: string | null;
  capturedAt?: number | null;
}

export interface KycProvenanceVerificationResult {
  address: string;
  valid: boolean;
  totalDecisions: number;
  chainedDecisions: number;
  latestDecisionHash: string | null;
  violations: string[];
}

export interface KycAuditEntry {
  id: string;
  address: string;
  fromStatus: KycStatus | null;
  toStatus: KycStatus;
  source: KycStatusSource;
  actor: string | null;
  reviewerRole?: string | null;
  reason: string | null;
  providerReference: string | null;
  evidenceRefs?: KycEvidenceReference[];
  sequence?: number;
  previousDecisionHash?: string | null;
  decisionHash?: string;
  idempotencyKey?: string | null;
  expiresAt: number | null;
  timestamp: number;
}

export interface KycDecisionHistoryResponse {
  address: string;
  decisions: KycAuditEntry[];
  total: number;
  provenance: KycProvenanceVerificationResult;
}

export interface KycRecord {
  address: string;
  status: KycStatus;
  source: KycStatusSource;
  actor: string | null;
  reason: string | null;
  providerReference: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

export interface AuthenticatedUser {
  walletAddress: string;
  kycStatus: KycStatus;
  roles?: string[];
  permissions?: string[];
  /** Present for tokens issued after session revocation support was added. */
  sessionId?: string;
  sessionVersion?: number;
}

export interface AuthenticatedRequest extends Request {
  user: AuthenticatedUser;
  requestId: string;
}
