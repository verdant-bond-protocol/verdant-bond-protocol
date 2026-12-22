import { Injectable, Logger } from '@nestjs/common';
import { TelemetryService } from '../common/services/telemetry.service';
import { CorrelationIdService } from '../common/services/correlation-id.service';
import {
  RepairJob,
  RepairStep,
  RepairCheckpoint,
  RepairReport,
  RepairRunState,
  RepairStepState,
} from './repair-tool.interface';
import { v4 as uuidv4 } from 'uuid';
import * as crypto from 'crypto';

export interface RepairCheckpointOptions {
  dryRun?: boolean;
  force?: boolean;
  actor: string;
  actorPermissions: string[];
}

@Injectable()
export class RepairCheckpointService {
  private readonly logger = new Logger(RepairCheckpointService.name);
  private readonly checkpoints = new Map<string, RepairCheckpoint>();
  private readonly repairHistory: RepairReport[] = [];

  constructor(
    private readonly telemetry: TelemetryService,
    private readonly correlationId: CorrelationIdService,
  ) {}

  /**
   * Create a new repair checkpoint for tracking a multi-step repair operation.
   */
  createCheckpoint(
    job: RepairJob,
    options: RepairCheckpointOptions,
  ): RepairCheckpoint {
    const runId = uuidv4();
    const planDigest = this.computePlanDigest(job);

    const checkpoint: RepairCheckpoint = {
      runId,
      jobId: job.id,
      planDigest,
      state: 'planned',
      actor: options.actor,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      steps: job.steps.map((step) => ({
        id: step.id,
        description: step.description,
        state: 'pending',
        attempts: 0,
      })),
    };

    this.checkpoints.set(runId, checkpoint);
    this.logger.log(
      `Created repair checkpoint for job ${job.id}`,
      { runId, planDigest },
    );

    return checkpoint;
  }

  /**
   * Execute a repair operation step by step, respecting checkpoints for resumption.
   */
  async executeRepair(
    checkpoint: RepairCheckpoint,
    job: RepairJob,
    options: RepairCheckpointOptions,
  ): Promise<RepairReport> {
    if (options.actor !== checkpoint.actor && !options.force) {
      throw new Error(
        'Repair can only be resumed by the same actor or with force flag',
      );
    }

    checkpoint.state = 'applying';
    checkpoint.updatedAt = new Date().toISOString();

    const report: RepairReport = {
      runId: checkpoint.runId,
      jobId: checkpoint.jobId,
      mode: options.dryRun ? 'dry-run' : 'apply',
      status: 'incomplete',
      planDigest: checkpoint.planDigest,
      steps: [],
      counters: { applied: 0, skipped: 0, failed: 0, rolledBack: 0 },
    };

    for (const step of job.steps) {
      const checkpointStep = checkpoint.steps.find((s) => s.id === step.id);
      if (!checkpointStep) {
        continue;
      }

      if (checkpointStep.state !== 'pending') {
        report.steps.push({
          id: step.id,
          description: step.description,
          state: checkpointStep.state as RepairStepState,
          healthy: checkpointStep.state === 'applied' || checkpointStep.state === 'skipped',
        });
        continue;
      }

      try {
        checkpointStep.attempts++;
        const isHealthy = await Promise.resolve(step.inspect());

        if (isHealthy) {
          checkpointStep.state = 'skipped';
          report.counters.skipped++;
          this.logger.debug(
            `Repair step ${step.id} skipped (already healthy)`,
          );
        } else if (!options.dryRun) {
          await Promise.resolve(step.apply());
          checkpointStep.state = 'applied';
          report.counters.applied++;
          this.logger.log(`Repair step ${step.id} applied`);
        } else {
          this.logger.log(
            `Repair step ${step.id} would be applied (dry-run)`,
          );
          checkpointStep.state = 'applied';
          report.counters.applied++;
        }

        report.steps.push({
          id: step.id,
          description: step.description,
          state: checkpointStep.state as RepairStepState,
          healthy: true,
        });
      } catch (error) {
        checkpointStep.state = 'failed';
        checkpointStep.lastError =
          error instanceof Error ? error.message : String(error);
        report.counters.failed++;
        report.steps.push({
          id: step.id,
          description: step.description,
          state: 'failed',
          healthy: false,
          lastError: checkpointStep.lastError,
        });

        this.logger.error(
          `Repair step ${step.id} failed: ${checkpointStep.lastError}`,
        );

        await this.rollbackFromStep(job, checkpoint, step.id, options);
        checkpoint.state = 'failed';
        report.status = 'failed';
        break;
      }

      checkpoint.updatedAt = new Date().toISOString();
      this.checkpoints.set(checkpoint.runId, checkpoint);
    }

    if (checkpoint.state !== 'failed') {
      checkpoint.state = 'applied';
      report.status = 'completed';
      this.logger.log(`Repair ${checkpoint.runId} completed successfully`);
    }

    checkpoint.updatedAt = new Date().toISOString();
    this.checkpoints.set(checkpoint.runId, checkpoint);
    this.repairHistory.push(report);

    this.telemetry.recordMetric('repair.completed', 1, {
      status: report.status,
      applied: report.counters.applied,
      failed: report.counters.failed,
      jobId: job.id,
    });

    return report;
  }

  /**
   * Resume a previously interrupted repair from its checkpoint.
   */
  async resumeRepair(
    runId: string,
    job: RepairJob,
    actor: string,
    force = false,
  ): Promise<RepairReport> {
    const checkpoint = this.checkpoints.get(runId);
    if (!checkpoint) {
      throw new Error(`Checkpoint ${runId} not found`);
    }

    return this.executeRepair(checkpoint, job, {
      actor,
      actorPermissions: [],
      force,
      dryRun: false,
    });
  }

  /**
   * Rollback all applied steps in reverse order.
   */
  private async rollbackFromStep(
    job: RepairJob,
    checkpoint: RepairCheckpoint,
    failedStepId: string,
    options: RepairCheckpointOptions,
  ): Promise<void> {
    const failedIndex = job.steps.findIndex((s) => s.id === failedStepId);
    if (failedIndex < 0) return;

    for (let i = failedIndex - 1; i >= 0; i--) {
      const step = job.steps[i];
      const checkpointStep = checkpoint.steps.find((s) => s.id === step.id);

      if (checkpointStep?.state === 'applied' && step.rollback) {
        try {
          await Promise.resolve(step.rollback());
          checkpointStep.state = 'rolled-back';
          this.logger.log(`Rolled back step ${step.id}`);
        } catch (error) {
          this.logger.error(
            `Failed to rollback step ${step.id}: ${error}`,
          );
        }
      }
    }

    checkpoint.state = 'rolled-back';
  }

  /**
   * Get the current state of a repair checkpoint.
   */
  getCheckpoint(runId: string): RepairCheckpoint | null {
    return this.checkpoints.get(runId) ?? null;
  }

  /**
   * List all checkpoints for a job.
   */
  listCheckpointsForJob(jobId: string): RepairCheckpoint[] {
    return Array.from(this.checkpoints.values()).filter(
      (c) => c.jobId === jobId,
    );
  }

  /**
   * Get repair history with optional filtering.
   */
  getRepairHistory(jobId?: string, actor?: string): RepairReport[] {
    return this.repairHistory.filter(
      (r) =>
        (!jobId || r.jobId === jobId) &&
        (!actor || r.runId.startsWith(actor)),
    );
  }

  private computePlanDigest(job: RepairJob): string {
    const planJson = JSON.stringify(
      job.steps.map((s) => ({ id: s.id, description: s.description })),
    );
    return crypto.createHash('sha256').update(planJson).digest('hex');
  }
}
