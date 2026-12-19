import { Injectable, Logger, Optional } from '@nestjs/common';
import { JobQueueService } from './job-queue.service';
import { JobType, JOB_PROCESSING_TIMEOUT_MS } from '../interfaces/job.interface';
import { TelemetryService } from '../../common/services/telemetry.service';
import { resolveWorkerConcurrency } from './worker-concurrency';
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

  async processNextJob(): Promise<boolean> {
    // Backpressure: with every slot busy, leave the job in the queue instead of
    // claiming work this worker cannot start. The slot is taken synchronously,
    // before any await, so concurrent callers can never overshoot the bound.
    if (this.inFlight >= this.maxConcurrency) {
      return false;
    }

    this.inFlight++;
    try {
      const job = await this.jobQueue.dequeue();
      if (!job) {
        return false;
      }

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
    }
  }

  async startProcessing(intervalMs = 5000): Promise<void> {
    this.logger.log(
      `Starting worker with ${intervalMs}ms interval and concurrency ${this.maxConcurrency}`,
    );

    const process = async () => {
      try {
        const processed = await this.processNextJob();
        if (!processed) {
          // No job available, wait before next check
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
        setImmediate(process);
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
