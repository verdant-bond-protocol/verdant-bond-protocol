import { Injectable, Logger } from '@nestjs/common';
import { TelemetryService } from '../../common/services/telemetry.service';
import {
  DeadLetterEntry,
  DeadLetterInspectionResult,
  DeadLetterPageOptions,
  DeadLetterPage,
  DeadLetterRetryRequest,
  DeadLetterRetryResult,
} from '../interfaces/dead-letter-queue.interface';
import { Job, JobStatus } from '../interfaces/job.interface';
import { JobQueueService } from './job-queue.service';
import { v4 as uuidv4 } from 'uuid';

@Injectable()
export class DeadLetterQueueService {
  private readonly logger = new Logger(DeadLetterQueueService.name);
  private readonly deadLetterEntries = new Map<string, DeadLetterEntry>();

  constructor(
    private readonly jobQueue: JobQueueService,
    private readonly telemetry: TelemetryService,
  ) {}

  /**
   * Record a job entry into the dead-letter queue with full error context.
   */
  async recordFailure(
    job: Job,
    error: Error,
    metadata?: Record<string, any>,
  ): Promise<DeadLetterEntry> {
    const entry: DeadLetterEntry = {
      id: uuidv4(),
      jobId: job.id,
      jobType: job.type,
      correlationId: job.correlationId,
      status: JobStatus.DEAD_LETTER,
      error: error.message,
      errorStack: error.stack,
      retryCount: job.retries,
      maxRetries: job.maxRetries,
      payload: job.payload.data,
      metadata,
      createdAt: job.createdAt,
      failedAt: new Date(),
      retryDecision: 'PENDING',
    };

    this.deadLetterEntries.set(entry.id, entry);
    this.telemetry.recordMetric('dead_letter.recorded', 1, {
      jobType: job.type,
      correlationId: job.correlationId,
    });

    this.logger.warn(`Dead-letter entry recorded for job ${job.id}`, entry.id);
    return entry;
  }

  /**
   * Inspect a dead-letter entry and determine if it's safe to retry.
   * Uses error classification heuristics to identify transient vs. permanent failures.
   */
  async inspectEntry(entry: DeadLetterEntry): Promise<DeadLetterInspectionResult> {
    const errorType = this.classifyError(entry.error, entry.errorStack);
    const isTransient = this.isTransientError(errorType);
    const isIdempotent = await this.checkIdempotency(entry);

    const analysis = {
      errorType,
      isTransient,
      isIdempotent,
      rootCause: this.analyzeRootCause(entry),
      recommendations: this.generateRecommendations(errorType, isTransient),
    };

    const status = this.determineInspectionStatus(isTransient, isIdempotent);

    const result: DeadLetterInspectionResult = {
      jobId: entry.jobId,
      correlationId: entry.correlationId,
      status,
      analysis,
    };

    entry.inspectedAt = new Date();
    entry.inspectionNotes = JSON.stringify(analysis);
    entry.retryDecision = status === 'SAFE_TO_RETRY' ? 'SAFE_TO_RETRY' : 'UNSAFE';

    this.telemetry.recordMetric('dead_letter.inspected', 1, {
      decision: entry.retryDecision,
      correlationId: entry.correlationId,
    });

    return result;
  }

  /**
   * Get paginated view of dead-letter queue with filtering and sorting.
   */
  async listDeadLetters(options: DeadLetterPageOptions): Promise<DeadLetterPage> {
    let entries = Array.from(this.deadLetterEntries.values());

    if (options.jobType) {
      entries = entries.filter((e) => e.jobType === options.jobType);
    }
    if (options.correlationId) {
      entries = entries.filter((e) => e.correlationId === options.correlationId);
    }
    if (options.status) {
      entries = entries.filter((e) => e.retryDecision === options.status);
    }
    if (options.startDate) {
      entries = entries.filter((e) => e.failedAt >= options.startDate!);
    }
    if (options.endDate) {
      entries = entries.filter((e) => e.failedAt <= options.endDate!);
    }

    entries.sort((a, b) => b.failedAt.getTime() - a.failedAt.getTime());

    const total = entries.length;
    const items = entries.slice(
      options.offset,
      options.offset + options.limit,
    );

    return {
      items,
      total,
      hasMore: options.offset + options.limit < total,
    };
  }

  /**
   * Retry one or more dead-letter entries, optionally with remediation.
   */
  async retryEntries(
    request: DeadLetterRetryRequest,
  ): Promise<DeadLetterRetryResult[]> {
    const results: DeadLetterRetryResult[] = [];

    for (const jobId of request.jobIds) {
      try {
        const entry = Array.from(this.deadLetterEntries.values()).find(
          (e) => e.jobId === jobId,
        );

        if (!entry) {
          results.push({
            jobId,
            retriedAt: new Date(),
            status: 'REJECTED',
            reason: 'Entry not found in dead-letter queue',
          });
          continue;
        }

        if (!request.force && entry.retryDecision !== 'SAFE_TO_RETRY') {
          results.push({
            jobId,
            retriedAt: new Date(),
            status: 'REJECTED',
            reason: `Unsafe to retry (decision: ${entry.retryDecision})`,
          });
          continue;
        }

        const remediatedPayload = request.remediationDetails
          ? { ...entry.payload, ...request.remediationDetails }
          : entry.payload;

        const newJob = await this.jobQueue.enqueue({
          type: entry.jobType as any,
          data: remediatedPayload,
          correlationId: entry.correlationId,
          idempotencyKey: entry.jobId,
        });

        entry.remediationApplied = {
          type: 'RETRY',
          appliedAt: new Date(),
          details: request.remediationDetails || {},
        };

        results.push({
          jobId,
          retriedAt: new Date(),
          newJobId: newJob.id,
          status: 'QUEUED',
        });

        this.telemetry.recordMetric('dead_letter.retried', 1, {
          original: jobId,
          new: newJob.id,
          correlationId: entry.correlationId,
        });
      } catch (error) {
        results.push({
          jobId,
          retriedAt: new Date(),
          status: 'ERROR',
          reason: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    return results;
  }

  private classifyError(error: string, stack?: string): string {
    const lowerError = error.toLowerCase();
    if (
      lowerError.includes('timeout') ||
      lowerError.includes('econnrefused') ||
      lowerError.includes('econnreset')
    ) {
      return 'NETWORK_TRANSIENT';
    }
    if (
      lowerError.includes('rate limit') ||
      lowerError.includes('too many requests')
    ) {
      return 'RATE_LIMIT';
    }
    if (lowerError.includes('not found') || lowerError.includes('404')) {
      return 'NOT_FOUND';
    }
    if (
      lowerError.includes('unauthorized') ||
      lowerError.includes('forbidden')
    ) {
      return 'AUTH_ERROR';
    }
    if (lowerError.includes('conflict')) {
      return 'CONFLICT';
    }
    return 'UNKNOWN';
  }

  private isTransientError(errorType: string): boolean {
    return [
      'NETWORK_TRANSIENT',
      'RATE_LIMIT',
    ].includes(errorType);
  }

  private async checkIdempotency(entry: DeadLetterEntry): Promise<boolean> {
    return entry.payload.idempotencyKey !== undefined;
  }

  private analyzeRootCause(entry: DeadLetterEntry): string {
    const errorType = this.classifyError(entry.error, entry.errorStack);
    const causePairs: Record<string, string> = {
      NETWORK_TRANSIENT: 'Transient network issue, safe to retry',
      RATE_LIMIT: 'Rate limited by dependency, requires backoff',
      NOT_FOUND: 'Resource not found, permanent failure',
      AUTH_ERROR: 'Authentication/authorization failure',
      CONFLICT: 'Conflict detected, may require state inspection',
      UNKNOWN: 'Error type unknown, manual inspection recommended',
    };
    return causePairs[errorType] || 'Unable to determine root cause';
  }

  private generateRecommendations(
    errorType: string,
    isTransient: boolean,
  ): string[] {
    const recommendations: string[] = [];

    if (isTransient) {
      recommendations.push('Safe to retry with exponential backoff');
      recommendations.push('Monitor for rate limit patterns');
    } else {
      recommendations.push('Manual inspection required');
      recommendations.push('Check if external resource state has changed');
      recommendations.push('Verify payload correctness');
    }

    if (errorType === 'CONFLICT') {
      recommendations.push('Inspect current system state before retry');
    }

    return recommendations;
  }

  private determineInspectionStatus(
    isTransient: boolean,
    isIdempotent: boolean,
  ): 'SAFE_TO_RETRY' | 'UNSAFE' | 'REQUIRES_MANUAL_INTERVENTION' {
    if (isTransient && isIdempotent) {
      return 'SAFE_TO_RETRY';
    }
    if (isTransient) {
      return 'REQUIRES_MANUAL_INTERVENTION';
    }
    return 'UNSAFE';
  }
}
