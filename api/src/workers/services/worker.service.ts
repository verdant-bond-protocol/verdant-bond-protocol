import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { JobQueueService } from './job-queue.service';
import { JobType, JOB_PROCESSING_TIMEOUT_MS } from '../interfaces/job.interface';
import { TelemetryService } from '../../common/services/telemetry.service';
import {
  WorkerBackpressureConfig,
  WorkerBackpressureStats,
  computeWorkerBackoffMs,
  evaluateWorkerAdmission,
  resolveWorkerBackpressureConfig,
  resolveWorkerConcurrency,
} from './worker-concurrency';
import { classifyPressure } from './queue-backpressure';
import { WorkerCorrelationContextService } from './worker-correlation-context.service';

export interface JobHandler {
  handle(payload: any): Promise<Record<string, any>>;
}

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);
  private readonly handlers = new Map<JobType, JobHandler>();
  /** Jobs currently claimed by this worker; never exceeds `maxConcurrency`. */
  private inFlight = 0;
  private readonly maxConcurrency = resolveWorkerConcurrency();
  private readonly backpressureConfig: WorkerBackpressureConfig = resolveWorkerBackpressureConfig();
  private readonly inFlightByType: Partial<Record<JobType, number>> = {};
  private paused = false;
  private draining = false;
  private consecutiveFailures = 0;
  private shedCount = 0;
  private backoffUntilMs = 0;
  private drainWaiters: Array<() => void> = [];

  constructor(
    private readonly jobQueue: JobQueueService,
    private readonly telemetry: TelemetryService,
    @Optional() private readonly correlationContext?: WorkerCorrelationContextService,
  ) {}

  registerHandler(jobType: JobType, handler: JobHandler): void {
    this.handlers.set(jobType, handler);
    this.logger.log(`Registered handler for job type: ${jobType}`);
  }

  /** Slot usage, for health checks and tests. */
  getStats(): { inFlight: number; maxConcurrency: number } {
    return { inFlight: this.inFlight, maxConcurrency: this.maxConcurrency };
  }

  /** Extended worker concurrency and backpressure telemetry (#650). */
  getBackpressureStats(): WorkerBackpressureStats {
    return {
      inFlight: this.inFlight,
      maxConcurrency: this.maxConcurrency,
      availableSlots: Math.max(0, this.maxConcurrency - this.inFlight),
      utilization:
        this.maxConcurrency > 0
          ? Number((this.inFlight / this.maxConcurrency).toFixed(3))
          : 1,
      pressureLevel: classifyPressure(
        this.inFlight,
        this.maxConcurrency,
        this.backpressureConfig.highWatermarkRatio,
      ),
      draining: this.draining,
      paused: this.paused,
      consecutiveFailures: this.consecutiveFailures,
      shedCount: this.shedCount,
      backoffUntilMs: this.backoffUntilMs,
      inFlightByType: { ...this.inFlightByType },
    };
  }

  pauseWorker(actor: { id: string; role: string }): WorkerBackpressureStats {
    this.assertOperatorAuthorized(actor);
    this.paused = true;
    return this.getBackpressureStats();
  }

  resumeWorker(actor: { id: string; role: string }): WorkerBackpressureStats {
    this.assertOperatorAuthorized(actor);
    this.paused = false;
    this.draining = false;
    this.backoffUntilMs = 0;
    return this.getBackpressureStats();
  }

  async drainAndStop(timeoutMs = 5_000): Promise<{ drained: boolean; remainingInFlight: number }> {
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

  private assertOperatorAuthorized(actor: { id: string; role: string }): void {
    const allowed = ['admin', 'operator', 'settlement_admin'];
    if (!actor?.role || !allowed.includes(actor.role.toLowerCase())) {
      throw new ForbiddenException(`Role '${actor?.role}' is not authorized to control worker concurrency`);
    }
  }

  async processNextJob(): Promise<boolean> {
    // Backpressure: with every slot busy, leave the job in the queue instead of
    // claiming work this worker cannot start. The slot is taken synchronously,
    // before any await, so concurrent callers can never overshoot the bound.
    const admission = evaluateWorkerAdmission(this.backpressureConfig, {
      inFlight: this.inFlight,
      inFlightByType: this.inFlightByType,
      paused: this.paused,
      draining: this.draining,
      backoffUntilMs: this.backoffUntilMs,
    });
    if (!admission.admitted) {
      this.shedCount++;
      return false;
    }

    this.inFlight++;
    let claimedType: JobType | undefined;
    try {
      const job = await this.jobQueue.dequeue();
      if (!job) {
        return false;
      }
      claimedType = job.type;
      this.inFlightByType[claimedType] = (this.inFlightByType[claimedType] ?? 0) + 1;

      const startTime = Date.now();
      const handler = this.handlers.get(job.type);

      if (!handler) {
        this.logger.error(`No handler registered for job type: ${job.type}`);
        await this.jobQueue.markFailure(job.id, `No handler for type ${job.type}`);
        return true;
      }

      try {
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Job processing timeout')), JOB_PROCESSING_TIMEOUT_MS),
        );

        // Every attempt, first or retry, runs under the job's own correlation
        // id (#657), so handler logs and any job it enqueues share it.
        const run = () => handler.handle(job.payload.data);
        const attempt = this.correlationContext
          ? this.correlationContext.executeWithContext(job, run)
          : run();
        const result = await Promise.race([attempt, timeoutPromise]);
        await this.jobQueue.markSuccess(job.id, result as Record<string, any>);
        this.consecutiveFailures = 0;
        this.backoffUntilMs = 0;

        this.telemetry.emit({
          operation: `job:${job.type}`,
          actorType: 'system',
          result: 'success',
          durationMs: Date.now() - startTime,
          correlationId: job.correlationId,
          userId: job.payload.userId,
        });

        return true;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        const shouldRetry = await this.jobQueue.markFailure(job.id, errorMsg);
        this.consecutiveFailures++;
        if (this.backpressureConfig.enabled) {
          const backoffMs = computeWorkerBackoffMs(
            this.backpressureConfig.backoffBaseMs,
            this.backpressureConfig.backoffMaxMs,
            this.consecutiveFailures,
            this.backpressureConfig.failureThreshold,
          );
          if (backoffMs > 0) {
            this.backoffUntilMs = Math.max(this.backoffUntilMs, Date.now() + backoffMs);
          }
        }

        this.telemetry.emit({
          operation: `job:${job.type}`,
          actorType: 'system',
          result: shouldRetry ? 'failure' : 'failure',
          durationMs: Date.now() - startTime,
          correlationId: job.correlationId,
          userId: job.payload.userId,
          error: errorMsg,
          errorCode: shouldRetry ? '500' : 'DEAD_LETTER',
        });

        return true;
      }
    } finally {
      this.inFlight--;
      if (claimedType !== undefined) {
        const remaining = this.inFlightByType[claimedType] ?? 0;
        if (remaining <= 1) delete this.inFlightByType[claimedType];
        else this.inFlightByType[claimedType] = remaining - 1;
      }
      if (this.inFlight === 0 && this.drainWaiters.length > 0) {
        const waiters = this.drainWaiters;
        this.drainWaiters = [];
        waiters.forEach((resolve) => resolve());
      }
    }
  }

  async startProcessing(intervalMs = 5000): Promise<void> {
    this.logger.log(
      `Starting worker with ${intervalMs}ms interval and concurrency ${this.maxConcurrency}`,
    );

    const process = async () => {
      try {
        const processed = await this.processNextJob();
        if (this.draining) return;
        if (!processed) {
          const backoffWait = Math.max(0, this.backoffUntilMs - Date.now());
          const waitMs = Math.max(intervalMs, backoffWait);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        if (!this.draining) setImmediate(process);
      } catch (error) {
        this.logger.error(`Worker error: ${error}`);
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        setImmediate(process);
      }
    };

    // One polling loop per slot; processNextJob enforces the bound itself.
    for (let slot = 0; slot < this.maxConcurrency; slot++) {
      process();
    }
  }
}
