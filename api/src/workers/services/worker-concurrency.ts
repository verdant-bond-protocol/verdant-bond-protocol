import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../../common/errors/error-codes';
import { JobType } from '../interfaces/job.interface';
import { PressureLevel, classifyPressure } from './queue-backpressure';

/**
 * Bounded worker concurrency with backpressure (#557, #650).
 *
 * `WorkerService` claims at most `maxConcurrency` jobs at once, enforces
 * high-watermark pressure classification, applies bounded cooldown backoff
 * on consecutive downstream failures, and supports graceful drain/pause.
 * `WorkerConcurrencyCoordinator` additionally enforces bounded work-pool
 * admission with per-type caps and explicit backpressure rejections.
 */

/** One job at a time: the behaviour before concurrency became configurable. */
export const DEFAULT_WORKER_CONCURRENCY = 1;

/** Hard ceiling so a typo such as 10000 cannot unbound the worker. */
export const MAX_WORKER_CONCURRENCY = 32;

export const DEFAULT_WORKER_HIGH_WATERMARK_RATIO = 0.8;
export const DEFAULT_WORKER_BACKOFF_BASE_MS = 250;
export const DEFAULT_WORKER_BACKOFF_MAX_MS = 10_000;
export const DEFAULT_WORKER_FAILURE_THRESHOLD = 5;

const positiveInt = (raw: string | undefined, fallback: number, min = 1): number => {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) return fallback;
  return parsed;
};

const ratioInUnitInterval = (raw: string | undefined, fallback: number): number => {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : fallback;
};

/**
 * Resolve the concurrency bound from the environment.
 *
 *   WORKER_CONCURRENCY=<n>   jobs processed at once, 1..MAX_WORKER_CONCURRENCY
 *
 * A missing, non-integer or non-positive value keeps the default rather than
 * unbounding or stalling the worker; values above the ceiling are clamped.
 * Unsetting the variable is the rollback path.
 */
export function resolveWorkerConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.WORKER_CONCURRENCY);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_WORKER_CONCURRENCY;
  return Math.min(parsed, MAX_WORKER_CONCURRENCY);
}

export interface WorkerBackpressureConfig {
  enabled: boolean;
  maxConcurrency: number;
  highWatermarkRatio: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  failureThreshold: number;
  perTypeMaxConcurrency: Partial<Record<JobType, number>>;
}

export function resolveWorkerBackpressureConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkerBackpressureConfig {
  const maxConcurrency = resolveWorkerConcurrency(env);
  const backoffBaseMs = positiveInt(
    env.WORKER_BACKOFF_BASE_MS,
    DEFAULT_WORKER_BACKOFF_BASE_MS,
    10,
  );
  const backoffMaxMs = Math.max(
    backoffBaseMs,
    positiveInt(env.WORKER_BACKOFF_MAX_MS, DEFAULT_WORKER_BACKOFF_MAX_MS, backoffBaseMs),
  );
  const perTypeMaxConcurrency: Partial<Record<JobType, number>> = {};
  for (const type of Object.values(JobType)) {
    const raw = env[`WORKER_TYPE_CONCURRENCY_${type.toUpperCase()}`];
    if (raw !== undefined) {
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed >= 1) {
        perTypeMaxConcurrency[type] = Math.min(parsed, maxConcurrency);
      }
    }
  }
  return {
    enabled: env.WORKER_CONCURRENCY_BACKPRESSURE !== 'off',
    maxConcurrency,
    highWatermarkRatio: ratioInUnitInterval(
      env.WORKER_HIGH_WATERMARK_RATIO,
      DEFAULT_WORKER_HIGH_WATERMARK_RATIO,
    ),
    backoffBaseMs,
    backoffMaxMs,
    failureThreshold: positiveInt(
      env.WORKER_FAILURE_THRESHOLD,
      DEFAULT_WORKER_FAILURE_THRESHOLD,
      1,
    ),
    perTypeMaxConcurrency,
  };
}

export type WorkerRejectReason =
  | 'paused'
  | 'draining'
  | 'cooldown_backpressure'
  | 'worker_saturated'
  | 'type_concurrency_limit';

export interface WorkerSlotSnapshot {
  inFlight: number;
  inFlightByType: Partial<Record<JobType, number>>;
  paused: boolean;
  draining: boolean;
  backoffUntilMs: number;
}

export interface WorkerAdmissionDecision {
  admitted: boolean;
  reason?: WorkerRejectReason;
  retryAfterMs?: number;
  pressureLevel: PressureLevel;
}

export function computeWorkerBackoffMs(
  baseMs: number,
  maxMs: number,
  consecutiveFailures: number,
  failureThreshold = 1,
): number {
  if (consecutiveFailures < failureThreshold) return 0;
  const exponent = Math.min(10, consecutiveFailures - failureThreshold);
  return Math.min(maxMs, baseMs * Math.pow(2, exponent));
}

export function evaluateWorkerAdmission(
  config: WorkerBackpressureConfig,
  snapshot: WorkerSlotSnapshot,
  jobType?: JobType,
  nowMs = Date.now(),
): WorkerAdmissionDecision {
  const pressureLevel = classifyPressure(
    snapshot.inFlight,
    config.maxConcurrency,
    config.highWatermarkRatio,
  );

  if (snapshot.draining) {
    return { admitted: false, reason: 'draining', retryAfterMs: config.backoffBaseMs, pressureLevel };
  }
  if (snapshot.paused) {
    return { admitted: false, reason: 'paused', retryAfterMs: config.backoffBaseMs, pressureLevel };
  }
  if (config.enabled && snapshot.backoffUntilMs > nowMs) {
    return {
      admitted: false,
      reason: 'cooldown_backpressure',
      retryAfterMs: snapshot.backoffUntilMs - nowMs,
      pressureLevel,
    };
  }
  if (snapshot.inFlight >= config.maxConcurrency) {
    return {
      admitted: false,
      reason: 'worker_saturated',
      retryAfterMs: config.backoffBaseMs,
      pressureLevel: 'saturated',
    };
  }
  if (config.enabled && jobType !== undefined) {
    const typeCap = config.perTypeMaxConcurrency[jobType];
    const currentTypeInFlight = snapshot.inFlightByType[jobType] ?? 0;
    if (typeCap !== undefined && currentTypeInFlight >= typeCap) {
      return {
        admitted: false,
        reason: 'type_concurrency_limit',
        retryAfterMs: config.backoffBaseMs,
        pressureLevel,
      };
    }
  }
  return { admitted: true, pressureLevel };
}

export class WorkerBackpressureException extends HttpException {
  constructor(
    readonly reason: WorkerRejectReason,
    readonly retryAfterMs: number,
  ) {
    const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    super(
      {
        error: 'Worker Backpressure',
        code: ErrorCode.QUEUE_BACKPRESSURE,
        message: `Worker concurrency saturated (${reason}); retry after ${retryAfterSeconds}s`,
        reason,
        retryAfterMs,
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

export interface WorkerBackpressureStats {
  inFlight: number;
  maxConcurrency: number;
  availableSlots: number;
  utilization: number;
  pressureLevel: PressureLevel;
  draining: boolean;
  paused: boolean;
  consecutiveFailures: number;
  shedCount: number;
  backoffUntilMs: number;
  inFlightByType: Partial<Record<JobType, number>>;
}

/**
 * In-process bounded worker pool coordinator (#650). Enforces global and
 * per-type concurrency slots, cooldown backpressure, and graceful drain.
 */
export class WorkerConcurrencyCoordinator {
  private readonly config: WorkerBackpressureConfig;
  private inFlight = 0;
  private readonly inFlightByType: Partial<Record<JobType, number>> = {};
  private paused = false;
  private draining = false;
  private consecutiveFailures = 0;
  private shedCount = 0;
  private backoffUntilMs = 0;
  private drainWaiters: Array<() => void> = [];

  constructor(config?: Partial<WorkerBackpressureConfig>) {
    const resolved = resolveWorkerBackpressureConfig();
    this.config = {
      ...resolved,
      ...config,
      perTypeMaxConcurrency: {
        ...resolved.perTypeMaxConcurrency,
        ...(config?.perTypeMaxConcurrency ?? {}),
      },
    };
  }

  tryAcquire(jobType?: JobType, nowMs = Date.now()): boolean {
    const decision = evaluateWorkerAdmission(
      this.config,
      {
        inFlight: this.inFlight,
        inFlightByType: this.inFlightByType,
        paused: this.paused,
        draining: this.draining,
        backoffUntilMs: this.backoffUntilMs,
      },
      jobType,
      nowMs,
    );
    if (!decision.admitted) {
      this.shedCount += 1;
      return false;
    }
    this.inFlight += 1;
    if (jobType !== undefined) {
      this.inFlightByType[jobType] = (this.inFlightByType[jobType] ?? 0) + 1;
    }
    return true;
  }

  release(jobType?: JobType, succeeded = true, nowMs = Date.now()): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (jobType !== undefined) {
      const current = this.inFlightByType[jobType] ?? 0;
      if (current <= 1) delete this.inFlightByType[jobType];
      else this.inFlightByType[jobType] = current - 1;
    }
    if (succeeded) {
      this.consecutiveFailures = 0;
      this.backoffUntilMs = 0;
    } else {
      this.consecutiveFailures += 1;
      if (this.config.enabled) {
        const backoff = computeWorkerBackoffMs(
          this.config.backoffBaseMs,
          this.config.backoffMaxMs,
          this.consecutiveFailures,
          this.config.failureThreshold,
        );
        if (backoff > 0) {
          this.backoffUntilMs = Math.max(this.backoffUntilMs, nowMs + backoff);
        }
      }
    }
    if (this.inFlight === 0 && this.drainWaiters.length > 0) {
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  async run<T>(jobType: JobType, task: () => Promise<T>, nowMs = Date.now()): Promise<T> {
    const decision = evaluateWorkerAdmission(
      this.config,
      {
        inFlight: this.inFlight,
        inFlightByType: this.inFlightByType,
        paused: this.paused,
        draining: this.draining,
        backoffUntilMs: this.backoffUntilMs,
      },
      jobType,
      nowMs,
    );
    if (!decision.admitted) {
      this.shedCount += 1;
      throw new WorkerBackpressureException(
        decision.reason ?? 'worker_saturated',
        decision.retryAfterMs ?? this.config.backoffBaseMs,
      );
    }

    this.inFlight += 1;
    this.inFlightByType[jobType] = (this.inFlightByType[jobType] ?? 0) + 1;
    let succeeded = false;
    try {
      const result = await task();
      succeeded = true;
      return result;
    } finally {
      this.release(jobType, succeeded);
    }
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.draining = false;
    this.backoffUntilMs = 0;
  }

  async drain(timeoutMs = 5_000): Promise<{ drained: boolean; remainingInFlight: number }> {
    this.draining = true;
    if (this.inFlight === 0) {
      return { drained: true, remainingInFlight: 0 };
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), timeoutMs);
      this.drainWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return { drained: this.inFlight === 0, remainingInFlight: this.inFlight };
  }

  getStats(): WorkerBackpressureStats {
    return {
      inFlight: this.inFlight,
      maxConcurrency: this.config.maxConcurrency,
      availableSlots: Math.max(0, this.config.maxConcurrency - this.inFlight),
      utilization:
        this.config.maxConcurrency > 0
          ? Number((this.inFlight / this.config.maxConcurrency).toFixed(3))
          : 1,
      pressureLevel: classifyPressure(
        this.inFlight,
        this.config.maxConcurrency,
        this.config.highWatermarkRatio,
      ),
      draining: this.draining,
      paused: this.paused,
      consecutiveFailures: this.consecutiveFailures,
      shedCount: this.shedCount,
      backoffUntilMs: this.backoffUntilMs,
      inFlightByType: { ...this.inFlightByType },
    };
  }
}
