import { JobStatus, Job } from './job.interface';

export interface DeadLetterEntry {
  id: string;
  jobId: string;
  jobType: string;
  correlationId: string;
  status: JobStatus;
  error: string;
  errorStack?: string;
  retryCount: number;
  maxRetries: number;
  payload: Record<string, any>;
  metadata?: Record<string, any>;
  createdAt: Date;
  failedAt: Date;
  inspectedAt?: Date;
  inspectionNotes?: string;
  retryDecision?: 'SAFE_TO_RETRY' | 'UNSAFE' | 'PENDING' | 'REMEDIATED';
  remediationApplied?: {
    type: string;
    appliedAt: Date;
    details: Record<string, any>;
  };
}

export interface DeadLetterActor {
  id: string;
  roles?: string[];
  permissions?: string[];
}

export interface DeadLetterInspectionResult {
  jobId: string;
  correlationId: string;
  status: 'SAFE_TO_RETRY' | 'UNSAFE' | 'REQUIRES_MANUAL_INTERVENTION';
  analysis: {
    errorType: string;
    isTransient: boolean;
    isIdempotent: boolean;
    rootCause?: string;
    recommendations: string[];
  };
  redactedPayload?: Record<string, any>;
  metadata?: Record<string, any>;
}

export interface DeadLetterRetryRequest {
  jobIds: string[];
  correlationId?: string;
  force?: boolean;
  dryRun?: boolean;
  remediationDetails?: Record<string, any>;
}

export interface DeadLetterDryRunItem {
  jobId: string;
  eligible: boolean;
  decision: string;
  reason: string;
  errorType?: string;
  isTransient?: boolean;
  isIdempotent?: boolean;
}

export interface DeadLetterBatchInspectFilter {
  jobType?: string;
  correlationId?: string;
  status?: 'PENDING' | 'SAFE_TO_RETRY' | 'UNSAFE' | 'REMEDIATED';
  limit?: number;
}

export interface DeadLetterRetryResult {
  jobId: string;
  retriedAt: Date;
  newJobId?: string;
  status: 'QUEUED' | 'REJECTED' | 'ERROR';
  reason?: string;
}

export interface DeadLetterPageOptions {
  offset: number;
  limit: number;
  jobType?: string;
  correlationId?: string;
  status?: 'PENDING' | 'SAFE_TO_RETRY' | 'UNSAFE' | 'REMEDIATED';
  startDate?: Date;
  endDate?: Date;
}

export interface DeadLetterPage {
  items: DeadLetterEntry[];
  total: number;
  hasMore: boolean;
}
