import { Injectable, Logger } from '@nestjs/common';
import { CorrelationIdService, CorrelationContext } from '../../common/services/correlation-id.service';
import { Job } from '../interfaces/job.interface';

@Injectable()
export class WorkerCorrelationContextService {
  private readonly logger = new Logger(WorkerCorrelationContextService.name);

  constructor(private readonly correlationIdService: CorrelationIdService) {}

  /**
   * Initialize correlation context for a job, linking it to the job's
   * correlation ID and creating a trace step for the worker.
   */
  createJobContext(job: Job): CorrelationContext {
    const context = this.correlationIdService.createContext(
      job.correlationId,
      job.id,
    );
    return context;
  }

  /**
   * Execute a job handler within its correlation context, ensuring
   * correlation ID propagation across the entire job lifecycle.
   */
  async executeWithContext<T>(
    job: Job,
    handler: () => Promise<T>,
  ): Promise<T> {
    const context = this.createJobContext(job);
    return this.correlationIdService.withContext(context, handler);
  }

  /**
   * Inject correlation ID and trace information into outbound
   * requests, job retries, and other side effects.
   */
  enrichJobPayload(job: Job): Record<string, any> {
    return {
      ...job.payload.data,
      _correlationId: job.correlationId,
      _traceChain: this.correlationIdService.getTraceInfo().traceChain,
      _workerExecutionId: this.correlationIdService.generateId(),
    };
  }

  /**
   * Log job execution with full correlation context for distributed tracing.
   */
  logJobExecution(job: Job, action: string, details?: Record<string, any>): void {
    const traceInfo = this.correlationIdService.getTraceInfo();
    this.logger.log(
      `${action} - Job: ${job.id}, Type: ${job.type}, ` +
      `Correlation: ${traceInfo.correlationId}, Retries: ${job.retries}`,
      { ...details, traceChain: traceInfo.traceChain },
    );
  }
}
