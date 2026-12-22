import { Injectable, Logger } from '@nestjs/common';
import { TelemetryService } from '../common/services/telemetry.service';
import { CorrelationIdService } from '../common/services/correlation-id.service';
import { RepairCheckpointService } from './repair-checkpoint.service';
import {
  RepairJob,
  RepairCheckpoint,
  RepairReport,
} from './repair-tool.interface';
import { v4 as uuidv4 } from 'uuid';

export interface RepairBatch {
  id: string;
  jobs: RepairJob[];
  correlationId: string;
  initiatedBy: string;
  initiatedAt: Date;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'PAUSED';
  dryRun: boolean;
  results: Map<string, RepairReport>;
}

@Injectable()
export class ResumableRepairOrchestrator {
  private readonly logger = new Logger(ResumableRepairOrchestrator.name);
  private readonly batches = new Map<string, RepairBatch>();
  private readonly jobToCheckpoint = new Map<string, string>();

  constructor(
    private readonly checkpointService: RepairCheckpointService,
    private readonly telemetry: TelemetryService,
    private readonly correlationId: CorrelationIdService,
  ) {}

  /**
   * Start a batch repair across multiple jobs with checkpoint support.
   */
  async startBatchRepair(
    jobs: RepairJob[],
    actor: string,
    options?: {
      dryRun?: boolean;
      batchId?: string;
    },
  ): Promise<RepairBatch> {
    const batchId = options?.batchId || uuidv4();
    const correlationId = this.correlationId.getCurrentId();

    const batch: RepairBatch = {
      id: batchId,
      jobs,
      correlationId,
      initiatedBy: actor,
      initiatedAt: new Date(),
      status: 'PENDING',
      dryRun: options?.dryRun ?? false,
      results: new Map(),
    };

    this.batches.set(batchId, batch);

    this.logger.log(
      `Started batch repair: ${batchId}`,
      { jobCount: jobs.length, dryRun: batch.dryRun },
    );

    this.telemetry.recordMetric('repair.batch.started', 1, {
      batchId,
      jobCount: jobs.length,
      correlationId,
    });

    return batch;
  }

  /**
   * Execute a batch repair, handling resumption from checkpoints.
   */
  async executeBatchRepair(batchId: string): Promise<RepairBatch> {
    const batch = this.batches.get(batchId);
    if (!batch) {
      throw new Error(`Batch ${batchId} not found`);
    }

    if (batch.status !== 'PENDING' && batch.status !== 'PAUSED') {
      throw new Error(`Batch ${batchId} is in state ${batch.status}`);
    }

    batch.status = 'IN_PROGRESS';

    for (const job of batch.jobs) {
      try {
        const existingCheckpoint = this.jobToCheckpoint.get(job.id);
        let report: RepairReport;

        if (existingCheckpoint) {
          this.logger.log(
            `Resuming repair for job ${job.id} from checkpoint ${existingCheckpoint}`,
          );
          report = await this.checkpointService.resumeRepair(
            existingCheckpoint,
            job,
            batch.initiatedBy,
          );
        } else {
          const checkpoint = this.checkpointService.createCheckpoint(job, {
            actor: batch.initiatedBy,
            actorPermissions: [],
            dryRun: batch.dryRun,
          });
          this.jobToCheckpoint.set(job.id, checkpoint.runId);
          report = await this.checkpointService.executeRepair(
            checkpoint,
            job,
            {
              actor: batch.initiatedBy,
              actorPermissions: [],
              dryRun: batch.dryRun,
            },
          );
        }

        batch.results.set(job.id, report);

        if (report.status === 'failed') {
          batch.status = 'PAUSED';
          this.logger.warn(
            `Batch ${batchId} paused after job ${job.id} failure`,
          );
          break;
        }
      } catch (error) {
        this.logger.error(
          `Error executing repair for job ${job.id}:`,
          error,
        );
        batch.status = 'FAILED';
        this.telemetry.recordMetric('repair.batch.failed', 1, {
          batchId,
          failedJob: job.id,
        });
        throw error;
      }
    }

    if (batch.status !== 'PAUSED') {
      batch.status = 'COMPLETED';
      this.logger.log(`Batch repair ${batchId} completed`);
    }

    this.telemetry.recordMetric('repair.batch.completed', 1, {
      batchId,
      status: batch.status,
      resultCount: batch.results.size,
    });

    return batch;
  }

  /**
   * Pause batch repair for investigation or intervention.
   */
  pauseBatchRepair(batchId: string): void {
    const batch = this.batches.get(batchId);
    if (!batch) {
      throw new Error(`Batch ${batchId} not found`);
    }
    batch.status = 'PAUSED';
    this.logger.log(`Batch ${batchId} paused`);
  }

  /**
   * Resume a paused batch repair.
   */
  async resumeBatchRepair(batchId: string): Promise<RepairBatch> {
    const batch = this.batches.get(batchId);
    if (!batch) {
      throw new Error(`Batch ${batchId} not found`);
    }
    if (batch.status !== 'PAUSED') {
      throw new Error(`Batch ${batchId} is not paused`);
    }
    batch.status = 'PENDING';
    return this.executeBatchRepair(batchId);
  }

  /**
   * Get status of a batch repair.
   */
  getBatchStatus(batchId: string): RepairBatch | null {
    return this.batches.get(batchId) ?? null;
  }

  /**
   * List all batches with optional filtering.
   */
  listBatches(actor?: string, status?: string): RepairBatch[] {
    return Array.from(this.batches.values()).filter(
      (b) =>
        (!actor || b.initiatedBy === actor) &&
        (!status || b.status === status),
    );
  }

  /**
   * Get repair results for a batch.
   */
  getBatchResults(batchId: string): Map<string, RepairReport> | null {
    const batch = this.batches.get(batchId);
    return batch?.results ?? null;
  }

  /**
   * Check if any repairs are still in flight.
   */
  hasInFlightRepairs(): boolean {
    return Array.from(this.batches.values()).some(
      (b) => b.status === 'IN_PROGRESS' || b.status === 'PENDING',
    );
  }
}
