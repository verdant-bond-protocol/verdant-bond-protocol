import {
  BadRequestException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Role } from '../auth/rbac';

/**
 * Performance budget policy for holder coupon distributions (#777).
 *
 * Enforces deterministic ceilings on batch size, holder cardinality, wall-clock
 * duration, heap allocation growth, and retry attempts so large holder
 * distributions cannot starve the API process or exceed Soroban execution limits.
 */
export interface HolderDistributionBudgetPolicy {
  /** Maximum holders processed in a single on-chain batch invocation. */
  maxHoldersPerBatch: number;
  /** Maximum total holders processed in a single distribution run. */
  maxHoldersPerRun: number;
  /** Maximum number of batches executed in a single run. */
  maxBatchesPerRun: number;
  /** Maximum wall-clock duration allowed for a single batch in milliseconds. */
  maxBatchDurationMs: number;
  /** Maximum cumulative wall-clock duration allowed for an entire run in milliseconds. */
  maxTotalDurationMs: number;
  /** Maximum heap memory growth allowed during a distribution run in bytes. */
  maxHeapDeltaBytes: number;
  /** Maximum transient-failure retry attempts per batch. */
  maxRetriesPerBatch: number;
  /** Base exponential backoff delay in milliseconds between retries. */
  retryBaseDelayMs: number;
}

/**
 * Hard protocol safety caps that even authorized overrides may not exceed.
 * Preserves Soroban transaction bounds (<= 100 holders/batch) and prevents
 * unbounded memory or CPU exhaustion.
 */
export const HARD_PROTOCOL_BUDGET_CAPS: Readonly<HolderDistributionBudgetPolicy> = Object.freeze({
  maxHoldersPerBatch: 100,
  maxHoldersPerRun: 100_000,
  maxBatchesPerRun: 2_000,
  maxBatchDurationMs: 30_000,
  maxTotalDurationMs: 120_000,
  maxHeapDeltaBytes: 256 * 1024 * 1024, // 256 MB
  maxRetriesPerBatch: 5,
  retryBaseDelayMs: 5_000,
});

/** Safe protocol defaults aligned with Soroban batch limits and CI/prod SLAs. */
export const DEFAULT_HOLDER_DISTRIBUTION_BUDGET: Readonly<HolderDistributionBudgetPolicy> =
  Object.freeze({
    maxHoldersPerBatch: 50,
    maxHoldersPerRun: 10_000,
    maxBatchesPerRun: 200,
    maxBatchDurationMs: 1_500,
    maxTotalDurationMs: 15_000,
    maxHeapDeltaBytes: 50 * 1024 * 1024, // 50 MB
    maxRetriesPerBatch: 2,
    retryBaseDelayMs: 25,
  });

export type DistributionBudgetMetric =
  | 'maxHoldersPerBatch'
  | 'maxHoldersPerRun'
  | 'maxBatchesPerRun'
  | 'maxBatchDurationMs'
  | 'maxTotalDurationMs'
  | 'maxHeapDeltaBytes'
  | 'maxRetriesPerBatch';

export interface DistributionBudgetViolation {
  metric: DistributionBudgetMetric;
  measured: number;
  limit: number;
  message: string;
}

export interface DistributionBudgetActor {
  actorId: string;
  role: string;
}

export interface DistributionBudgetAuditEntry {
  action: 'override' | 'reset' | 'clear_run_state';
  bondId: number;
  actorId: string;
  role: string;
  timestamp: string;
  reason?: string;
  previousPolicy?: HolderDistributionBudgetPolicy;
  newPolicy?: HolderDistributionBudgetPolicy;
}

export type DistributionRunStatus = 'in_progress' | 'completed' | 'budget_breached' | 'failed';

export interface BatchExecutionMetrics {
  offset: number;
  limit: number;
  durationMs: number;
  heapDeltaBytes: number;
  attempts: number;
  transactionHash: string;
}

export interface HolderDistributionRunState {
  bondId: number;
  periodIndex: number;
  reportId: number;
  totalHolders: number;
  /** Highest contiguous holder offset durably committed on-chain. */
  committedCursor: number;
  batchesExecuted: number;
  totalRetries: number;
  totalDurationMs: number;
  peakHeapDeltaBytes: number;
  lastTotalCredits: string;
  status: DistributionRunStatus;
  violations: DistributionBudgetViolation[];
  batchMetrics: BatchExecutionMetrics[];
  updatedAt: string;
}

export interface HolderDistributionBudgetSnapshot {
  bondId: number;
  policy: HolderDistributionBudgetPolicy;
  isOverridden: boolean;
  recentRuns: HolderDistributionRunState[];
}

export interface BudgetRuntimeHooks {
  nowMs?: () => number;
  heapUsedBytes?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
}

/**
 * Structured 503 exception thrown when a holder distribution exceeds its
 * performance budget. Includes `committedCursor` and `remainingHolders` so
 * operators or automated callers can safely resume without double-paying.
 */
export class DistributionBudgetExceededException extends HttpException {
  readonly code = 'DISTRIBUTION_PERFORMANCE_BUDGET_EXCEEDED';
  readonly bondId: number;
  readonly periodIndex: number;
  readonly committedCursor: number;
  readonly remainingHolders: number;
  readonly recoverable: boolean;
  readonly violations: DistributionBudgetViolation[];

  constructor(params: {
    bondId: number;
    periodIndex: number;
    committedCursor: number;
    remainingHolders: number;
    violations: DistributionBudgetViolation[];
    recoverable?: boolean;
  }) {
    const summary = params.violations.map((v) => v.message).join('; ');
    super(
      {
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'DISTRIBUTION_PERFORMANCE_BUDGET_EXCEEDED',
        message: `Holder distribution performance budget exceeded for bond ${params.bondId} period ${params.periodIndex}: ${summary}`,
        bondId: params.bondId,
        periodIndex: params.periodIndex,
        committedCursor: params.committedCursor,
        remainingHolders: params.remainingHolders,
        recoverable: params.recoverable ?? true,
        violations: params.violations,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
    this.bondId = params.bondId;
    this.periodIndex = params.periodIndex;
    this.committedCursor = params.committedCursor;
    this.remainingHolders = params.remainingHolders;
    this.recoverable = params.recoverable ?? true;
    this.violations = params.violations;
  }
}

export interface ExecuteBatchParams<T> {
  bondId: number;
  periodIndex: number;
  offset: number;
  limit: number;
  totalHolders: number;
  runStartMs?: number;
  runStartHeapBytes?: number;
  execute: () => Promise<T>;
  extractTxHash?: (result: T) => string;
}

export interface ExecuteRunParams<TBatchResult> {
  bondId: number;
  periodIndex: number;
  reportId: number;
  totalHolders: number;
  requestedBatchSize?: number;
  executeBatch: (offset: number, limit: number) => Promise<TBatchResult>;
  extractCursor: (result: TBatchResult) => number;
  extractTotalCredits: (result: TBatchResult) => string;
  extractTxHash: (result: TBatchResult) => string;
}

export interface ExecuteRunResult {
  bondId: number;
  periodIndex: number;
  totalCredits: string;
  holderCount: number;
  resumedFromCursor: number;
  batchesExecuted: number;
  totalRetries: number;
  totalDurationMs: number;
  peakHeapDeltaBytes: number;
}

const AUTHORIZED_OVERRIDE_ROLES = new Set<string>([Role.MAINTAINER, 'admin']);

@Injectable()
export class HolderDistributionBudgetService {
  private readonly logger = new Logger(HolderDistributionBudgetService.name);
  private readonly overrides = new Map<number, HolderDistributionBudgetPolicy>();
  private readonly runStates = new Map<string, HolderDistributionRunState>();
  private readonly auditLog: DistributionBudgetAuditEntry[] = [];

  private readonly nowMs: () => number;
  private readonly heapUsedBytes: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;

  constructor(@Optional() hooks?: BudgetRuntimeHooks) {
    this.nowMs = hooks?.nowMs ?? (() => performance.now());
    this.heapUsedBytes = hooks?.heapUsedBytes ?? (() => process.memoryUsage().heapUsed);
    this.sleepMs =
      hooks?.sleepMs ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private runKey(bondId: number, periodIndex: number): string {
    return `${bondId}:${periodIndex}`;
  }

  /** Returns the effective performance budget policy for a bond. */
  getPolicy(bondId?: number): HolderDistributionBudgetPolicy {
    if (bondId !== undefined && this.overrides.has(bondId)) {
      return { ...this.overrides.get(bondId)! };
    }
    return { ...DEFAULT_HOLDER_DISTRIBUTION_BUDGET };
  }

  /** Returns the current budget policy and recent distribution telemetry for a bond. */
  getBudgetSnapshot(bondId: number): HolderDistributionBudgetSnapshot {
    const recentRuns = Array.from(this.runStates.values()).filter((r) => r.bondId === bondId);
    return {
      bondId,
      policy: this.getPolicy(bondId),
      isOverridden: this.overrides.has(bondId),
      recentRuns,
    };
  }

  /** Returns the persisted run state for a specific (bondId, periodIndex) distribution. */
  getRunState(bondId: number, periodIndex: number): HolderDistributionRunState | undefined {
    const state = this.runStates.get(this.runKey(bondId, periodIndex));
    return state ? { ...state, violations: [...state.violations], batchMetrics: [...state.batchMetrics] } : undefined;
  }

  /** Returns immutable audit trail of budget override, reset, and recovery actions. */
  getAuditLog(): ReadonlyArray<DistributionBudgetAuditEntry> {
    return [...this.auditLog];
  }

  /**
   * Authorization-guarded override of a bond's holder distribution performance budget.
   * Only `maintainer` or `admin` actors may modify budgets, and all requested
   * bounds are validated against hard protocol safety caps.
   */
  overrideBudget(
    actor: DistributionBudgetActor | undefined,
    bondId: number,
    patch: Partial<HolderDistributionBudgetPolicy>,
    reason?: string,
  ): HolderDistributionBudgetPolicy {
    this.assertAuthorized(actor, 'override holder distribution performance budgets');

    const previousPolicy = this.getPolicy(bondId);
    const merged: HolderDistributionBudgetPolicy = {
      ...previousPolicy,
      ...patch,
    };

    this.validatePolicyBounds(merged);
    this.overrides.set(bondId, merged);

    this.auditLog.push({
      action: 'override',
      bondId,
      actorId: actor!.actorId,
      role: actor!.role,
      timestamp: new Date().toISOString(),
      reason,
      previousPolicy,
      newPolicy: { ...merged },
    });

    this.logger.log(
      `Holder distribution budget overridden for bond ${bondId} by ${actor!.actorId} (${actor!.role})`,
    );
    return { ...merged };
  }

  /**
   * Authorization-guarded rollback of a per-bond budget override back to
   * safe protocol defaults. Idempotent when no override is active.
   */
  resetBudgetOverride(
    actor: DistributionBudgetActor | undefined,
    bondId: number,
    reason?: string,
  ): HolderDistributionBudgetPolicy {
    this.assertAuthorized(actor, 'reset holder distribution performance budgets');

    const previousPolicy = this.getPolicy(bondId);
    this.overrides.delete(bondId);
    const restored = this.getPolicy(bondId);

    this.auditLog.push({
      action: 'reset',
      bondId,
      actorId: actor!.actorId,
      role: actor!.role,
      timestamp: new Date().toISOString(),
      reason,
      previousPolicy,
      newPolicy: { ...restored },
    });

    return restored;
  }

  /**
   * Authorization-guarded reset of a stored distribution run checkpoint.
   * Used during operator recovery after verifying on-chain period state.
   */
  clearRunState(
    actor: DistributionBudgetActor | undefined,
    bondId: number,
    periodIndex: number,
    reason?: string,
  ): boolean {
    this.assertAuthorized(actor, 'clear holder distribution run state');
    const deleted = this.runStates.delete(this.runKey(bondId, periodIndex));
    this.auditLog.push({
      action: 'clear_run_state',
      bondId,
      actorId: actor!.actorId,
      role: actor!.role,
      timestamp: new Date().toISOString(),
      reason,
    });
    return deleted;
  }

  /**
   * Pre-flight validation before any on-chain transaction is submitted.
   * Rejects oversized holder counts, batch limits, or batch counts early so
   * no partial on-chain state is mutated when a run cannot fit within budget.
   */
  validatePreflight(params: {
    bondId: number;
    periodIndex: number;
    totalHolders: number;
    batchSize: number;
    committedCursor?: number;
  }): HolderDistributionBudgetPolicy {
    const policy = this.getPolicy(params.bondId);
    const committedCursor = params.committedCursor ?? 0;
    const remainingHolders = Math.max(0, params.totalHolders - committedCursor);
    const violations: DistributionBudgetViolation[] = [];

    if (params.batchSize > policy.maxHoldersPerBatch) {
      violations.push({
        metric: 'maxHoldersPerBatch',
        measured: params.batchSize,
        limit: policy.maxHoldersPerBatch,
        message: `Batch size ${params.batchSize} exceeds maxHoldersPerBatch (${policy.maxHoldersPerBatch})`,
      });
    }

    if (params.totalHolders > policy.maxHoldersPerRun) {
      violations.push({
        metric: 'maxHoldersPerRun',
        measured: params.totalHolders,
        limit: policy.maxHoldersPerRun,
        message: `Holder count ${params.totalHolders} exceeds maxHoldersPerRun (${policy.maxHoldersPerRun})`,
      });
    }

    const effectiveBatchSize = Math.max(1, Math.min(params.batchSize, policy.maxHoldersPerBatch));
    const estimatedBatches =
      remainingHolders === 0 ? 0 : Math.ceil(remainingHolders / effectiveBatchSize);
    if (estimatedBatches > policy.maxBatchesPerRun) {
      violations.push({
        metric: 'maxBatchesPerRun',
        measured: estimatedBatches,
        limit: policy.maxBatchesPerRun,
        message: `Estimated batch count ${estimatedBatches} exceeds maxBatchesPerRun (${policy.maxBatchesPerRun})`,
      });
    }

    if (violations.length > 0) {
      throw new DistributionBudgetExceededException({
        bondId: params.bondId,
        periodIndex: params.periodIndex,
        committedCursor,
        remainingHolders,
        violations,
        recoverable: true,
      });
    }

    return policy;
  }

  /**
   * Executes a single holder distribution batch within performance budgets,
   * retrying transient failures up to `maxRetriesPerBatch` while respecting
   * latency and heap ceilings.
   */
  async executeBatchWithBudget<T>(
    params: ExecuteBatchParams<T>,
  ): Promise<{ result: T; metrics: BatchExecutionMetrics }> {
    const policy = this.getPolicy(params.bondId);
    const runStartMs = params.runStartMs ?? this.nowMs();
    const runStartHeap = params.runStartHeapBytes ?? this.heapUsedBytes();

    if (params.limit > policy.maxHoldersPerBatch) {
      throw new DistributionBudgetExceededException({
        bondId: params.bondId,
        periodIndex: params.periodIndex,
        committedCursor: params.offset,
        remainingHolders: Math.max(0, params.totalHolders - params.offset),
        violations: [
          {
            metric: 'maxHoldersPerBatch',
            measured: params.limit,
            limit: policy.maxHoldersPerBatch,
            message: `Batch limit ${params.limit} exceeds maxHoldersPerBatch (${policy.maxHoldersPerBatch})`,
          },
        ],
      });
    }

    let attempt = 0;
    const maxAttempts = policy.maxRetriesPerBatch + 1;
    let lastError: unknown;

    while (attempt < maxAttempts) {
      attempt += 1;
      const batchStartMs = this.nowMs();
      const batchStartHeap = this.heapUsedBytes();

      try {
        const result = await params.execute();
        const batchEndMs = this.nowMs();
        const batchEndHeap = this.heapUsedBytes();

        const durationMs = Math.max(0, Math.round((batchEndMs - batchStartMs) * 100) / 100);
        const totalElapsedMs = Math.max(0, Math.round((batchEndMs - runStartMs) * 100) / 100);
        const batchHeapDelta = Math.max(0, batchEndHeap - batchStartHeap);
        const runHeapDelta = Math.max(0, batchEndHeap - runStartHeap);
        const effectiveHeapDelta = Math.max(batchHeapDelta, runHeapDelta);

        const violations: DistributionBudgetViolation[] = [];
        if (durationMs > policy.maxBatchDurationMs) {
          violations.push({
            metric: 'maxBatchDurationMs',
            measured: durationMs,
            limit: policy.maxBatchDurationMs,
            message: `Batch duration ${durationMs}ms exceeded maxBatchDurationMs (${policy.maxBatchDurationMs}ms)`,
          });
        }
        if (totalElapsedMs > policy.maxTotalDurationMs) {
          violations.push({
            metric: 'maxTotalDurationMs',
            measured: totalElapsedMs,
            limit: policy.maxTotalDurationMs,
            message: `Total distribution duration ${totalElapsedMs}ms exceeded maxTotalDurationMs (${policy.maxTotalDurationMs}ms)`,
          });
        }
        if (effectiveHeapDelta > policy.maxHeapDeltaBytes) {
          violations.push({
            metric: 'maxHeapDeltaBytes',
            measured: effectiveHeapDelta,
            limit: policy.maxHeapDeltaBytes,
            message: `Heap allocation delta ${effectiveHeapDelta}B exceeded maxHeapDeltaBytes (${policy.maxHeapDeltaBytes}B)`,
          });
        }

        const metrics: BatchExecutionMetrics = {
          offset: params.offset,
          limit: params.limit,
          durationMs,
          heapDeltaBytes: effectiveHeapDelta,
          attempts: attempt,
          transactionHash: params.extractTxHash ? params.extractTxHash(result) : '',
        };

        if (violations.length > 0) {
          // This batch already committed on-chain, so advance committedCursor past it
          // so a subsequent resume does NOT re-pay holders in [offset, offset + limit).
          const committedCursor = Math.min(params.totalHolders, params.offset + params.limit);
          throw new DistributionBudgetExceededException({
            bondId: params.bondId,
            periodIndex: params.periodIndex,
            committedCursor,
            remainingHolders: Math.max(0, params.totalHolders - committedCursor),
            violations,
            recoverable: true,
          });
        }

        return { result, metrics };
      } catch (error) {
        if (error instanceof DistributionBudgetExceededException) {
          throw error;
        }

        lastError = error;
        const retryable = this.isRetryableError(error);
        const totalElapsedMs = Math.max(0, this.nowMs() - runStartMs);

        if (!retryable || attempt >= maxAttempts) {
          throw error;
        }

        const backoffMs = policy.retryBaseDelayMs * Math.pow(2, attempt - 1);
        if (totalElapsedMs + backoffMs > policy.maxTotalDurationMs) {
          throw new DistributionBudgetExceededException({
            bondId: params.bondId,
            periodIndex: params.periodIndex,
            committedCursor: params.offset,
            remainingHolders: Math.max(0, params.totalHolders - params.offset),
            violations: [
              {
                metric: 'maxTotalDurationMs',
                measured: Math.round((totalElapsedMs + backoffMs) * 100) / 100,
                limit: policy.maxTotalDurationMs,
                message: `Retry backoff would exceed maxTotalDurationMs (${policy.maxTotalDurationMs}ms)`,
              },
            ],
            recoverable: true,
          });
        }

        this.logger.warn(
          `Transient failure on bond ${params.bondId} period ${params.periodIndex} batch offset=${params.offset} (attempt ${attempt}/${maxAttempts}); retrying in ${backoffMs}ms`,
        );
        await this.sleepMs(backoffMs);
      }
    }

    throw lastError;
  }

  /**
   * Orchestrates a full multi-batch holder distribution with:
   * - Pre-flight cardinality & batch-count validation
   * - Idempotent cursor resume on retry (never double-pays committed holders)
   * - Per-batch retry budget for transient errors
   * - Latency and heap ceiling enforcement with safe mid-run halt
   */
  async executeDistributionRun<TBatchResult>(
    params: ExecuteRunParams<TBatchResult>,
  ): Promise<ExecuteRunResult> {
    const key = this.runKey(params.bondId, params.periodIndex);
    const existing = this.runStates.get(key);

    // Idempotent retry: if the period was already fully distributed, return cached result
    // without issuing duplicate on-chain payouts.
    if (
      existing &&
      existing.status === 'completed' &&
      existing.reportId === params.reportId &&
      existing.committedCursor >= params.totalHolders
    ) {
      return {
        bondId: params.bondId,
        periodIndex: params.periodIndex,
        totalCredits: existing.lastTotalCredits,
        holderCount: existing.totalHolders,
        resumedFromCursor: existing.committedCursor,
        batchesExecuted: 0,
        totalRetries: 0,
        totalDurationMs: 0,
        peakHeapDeltaBytes: existing.peakHeapDeltaBytes,
      };
    }

    const policy = this.getPolicy(params.bondId);
    const batchSize = params.requestedBatchSize ?? policy.maxHoldersPerBatch;
    const resumedFromCursor =
      existing && existing.reportId === params.reportId
        ? Math.min(existing.committedCursor, params.totalHolders)
        : 0;

    this.validatePreflight({
      bondId: params.bondId,
      periodIndex: params.periodIndex,
      totalHolders: params.totalHolders,
      batchSize,
      committedCursor: resumedFromCursor,
    });

    const runStartMs = this.nowMs();
    const runStartHeap = this.heapUsedBytes();

    const state: HolderDistributionRunState = {
      bondId: params.bondId,
      periodIndex: params.periodIndex,
      reportId: params.reportId,
      totalHolders: params.totalHolders,
      committedCursor: resumedFromCursor,
      batchesExecuted: existing?.batchesExecuted ?? 0,
      totalRetries: existing?.totalRetries ?? 0,
      totalDurationMs: existing?.totalDurationMs ?? 0,
      peakHeapDeltaBytes: existing?.peakHeapDeltaBytes ?? 0,
      lastTotalCredits: existing?.lastTotalCredits ?? '0',
      status: 'in_progress',
      violations: [],
      batchMetrics: existing ? [...existing.batchMetrics] : [],
      updatedAt: new Date().toISOString(),
    };
    this.runStates.set(key, state);

    let offset = resumedFromCursor;
    let batchesInThisAttempt = 0;
    let retriesInThisAttempt = 0;

    while (offset < params.totalHolders) {
      if (batchesInThisAttempt >= policy.maxBatchesPerRun) {
        const violation: DistributionBudgetViolation = {
          metric: 'maxBatchesPerRun',
          measured: batchesInThisAttempt + 1,
          limit: policy.maxBatchesPerRun,
          message: `Executed batches exceeded maxBatchesPerRun (${policy.maxBatchesPerRun})`,
        };
        state.status = 'budget_breached';
        state.violations = [violation];
        state.updatedAt = new Date().toISOString();
        throw new DistributionBudgetExceededException({
          bondId: params.bondId,
          periodIndex: params.periodIndex,
          committedCursor: state.committedCursor,
          remainingHolders: Math.max(0, params.totalHolders - state.committedCursor),
          violations: [violation],
          recoverable: true,
        });
      }

      const limit = Math.min(batchSize, params.totalHolders - offset);

      try {
        const { result, metrics } = await this.executeBatchWithBudget({
          bondId: params.bondId,
          periodIndex: params.periodIndex,
          offset,
          limit,
          totalHolders: params.totalHolders,
          runStartMs,
          runStartHeapBytes: runStartHeap,
          execute: () => params.executeBatch(offset, limit),
          extractTxHash: params.extractTxHash,
        });

        const nextCursor = params.extractCursor(result);
        if (nextCursor <= offset) {
          throw new ServiceUnavailableException(
            `Distribution cursor failed to advance (offset=${offset}, cursor=${nextCursor})`,
          );
        }

        batchesInThisAttempt += 1;
        retriesInThisAttempt += Math.max(0, metrics.attempts - 1);

        state.committedCursor = Math.min(params.totalHolders, nextCursor);
        state.batchesExecuted += 1;
        state.totalRetries += Math.max(0, metrics.attempts - 1);
        state.lastTotalCredits = params.extractTotalCredits(result);
        state.peakHeapDeltaBytes = Math.max(state.peakHeapDeltaBytes, metrics.heapDeltaBytes);
        state.batchMetrics.push(metrics);
        state.totalDurationMs = Math.max(
          0,
          Math.round((this.nowMs() - runStartMs) * 100) / 100,
        );
        state.updatedAt = new Date().toISOString();

        offset = state.committedCursor;
      } catch (error) {
        if (error instanceof DistributionBudgetExceededException) {
          // Preserve monotonic committed cursor from the breach payload
          state.committedCursor = Math.max(state.committedCursor, error.committedCursor);
          state.status = 'budget_breached';
          state.violations = [...error.violations];
          state.totalDurationMs = Math.max(
            0,
            Math.round((this.nowMs() - runStartMs) * 100) / 100,
          );
          state.updatedAt = new Date().toISOString();
          throw error;
        }

        state.status = 'failed';
        state.totalDurationMs = Math.max(
          0,
          Math.round((this.nowMs() - runStartMs) * 100) / 100,
        );
        state.updatedAt = new Date().toISOString();
        throw error;
      }
    }

    const attemptDurationMs = Math.max(0, Math.round((this.nowMs() - runStartMs) * 100) / 100);
    state.status = 'completed';
    state.totalDurationMs = attemptDurationMs;
    state.updatedAt = new Date().toISOString();

    return {
      bondId: params.bondId,
      periodIndex: params.periodIndex,
      totalCredits: state.lastTotalCredits,
      holderCount: params.totalHolders,
      resumedFromCursor,
      batchesExecuted: batchesInThisAttempt,
      totalRetries: retriesInThisAttempt,
      totalDurationMs: attemptDurationMs,
      peakHeapDeltaBytes: state.peakHeapDeltaBytes,
    };
  }

  private assertAuthorized(actor: DistributionBudgetActor | undefined, action: string): void {
    if (!actor || !actor.actorId || !AUTHORIZED_OVERRIDE_ROLES.has(actor.role)) {
      throw new ForbiddenException(
        `Forbidden: only maintainer or admin roles may ${action}`,
      );
    }
  }

  private validatePolicyBounds(policy: HolderDistributionBudgetPolicy): void {
    const positiveFields: Array<keyof HolderDistributionBudgetPolicy> = [
      'maxHoldersPerBatch',
      'maxHoldersPerRun',
      'maxBatchesPerRun',
      'maxBatchDurationMs',
      'maxTotalDurationMs',
      'maxHeapDeltaBytes',
    ];

    for (const field of positiveFields) {
      const value = policy[field];
      const cap = HARD_PROTOCOL_BUDGET_CAPS[field];
      if (!Number.isFinite(value) || value <= 0) {
        throw new BadRequestException(`Invalid performance budget: ${field} must be > 0`);
      }
      if (value > cap) {
        throw new BadRequestException(
          `Invalid performance budget: ${field} (${value}) exceeds hard protocol cap (${cap})`,
        );
      }
    }

    const nonNegativeFields: Array<'maxRetriesPerBatch' | 'retryBaseDelayMs'> = [
      'maxRetriesPerBatch',
      'retryBaseDelayMs',
    ];
    for (const field of nonNegativeFields) {
      const value = policy[field];
      const cap = HARD_PROTOCOL_BUDGET_CAPS[field];
      if (!Number.isFinite(value) || value < 0) {
        throw new BadRequestException(`Invalid performance budget: ${field} must be >= 0`);
      }
      if (value > cap) {
        throw new BadRequestException(
          `Invalid performance budget: ${field} (${value}) exceeds hard protocol cap (${cap})`,
        );
      }
    }

    if (policy.maxBatchDurationMs > policy.maxTotalDurationMs) {
      throw new BadRequestException(
        'Invalid performance budget: maxBatchDurationMs cannot exceed maxTotalDurationMs',
      );
    }
  }

  private isRetryableError(error: unknown): boolean {
    if (error instanceof BadRequestException || error instanceof ForbiddenException) {
      return false;
    }
    if (
      error instanceof GatewayTimeoutException ||
      error instanceof ServiceUnavailableException
    ) {
      return true;
    }
    if (error instanceof HttpException) {
      const status = error.getStatus();
      return status === HttpStatus.TOO_MANY_REQUESTS || status >= 500;
    }
    if (error instanceof Error) {
      return /timeout|temporar|transient|econnreset|etimedout|503|504|rate.?limit/i.test(
        error.message,
      );
    }
    return false;
  }
}
