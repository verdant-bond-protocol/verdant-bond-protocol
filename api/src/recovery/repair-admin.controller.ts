import {
  Controller,
  Post,
  Get,
  Param,
  Body,
  UseGuards,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ResumableRepairOrchestrator } from './resumable-repair.orchestrator';
import { RepairCheckpointService } from './repair-checkpoint.service';
import { RepairJob } from './repair-tool.interface';

@Controller('api/admin/repairs')
@UseGuards(AuthGuard('jwt'))
export class RepairAdminController {
  private readonly logger = new Logger(RepairAdminController.name);

  constructor(
    private readonly orchestrator: ResumableRepairOrchestrator,
    private readonly checkpointService: RepairCheckpointService,
  ) {}

  @Post('/batch')
  async startBatchRepair(
    @Body()
    body: {
      jobs: RepairJob[];
      actor: string;
      dryRun?: boolean;
      batchId?: string;
    },
  ) {
    this.logger.log(
      `Starting batch repair with ${body.jobs.length} jobs`,
      { actor: body.actor, dryRun: body.dryRun },
    );

    const batch = await this.orchestrator.startBatchRepair(
      body.jobs,
      body.actor,
      {
        dryRun: body.dryRun,
        batchId: body.batchId,
      },
    );

    return {
      batchId: batch.id,
      status: batch.status,
      jobCount: batch.jobs.length,
      correlationId: batch.correlationId,
    };
  }

  @Post('/batch/:batchId/execute')
  async executeBatchRepair(@Param('batchId') batchId: string) {
    this.logger.log(`Executing batch repair: ${batchId}`);

    const batch = await this.orchestrator.executeBatchRepair(batchId);

    return {
      batchId: batch.id,
      status: batch.status,
      resultCount: batch.results.size,
      results: Array.from(batch.results.entries()).map(([jobId, report]) => ({
        jobId,
        reportStatus: report.status,
        counters: report.counters,
      })),
    };
  }

  @Post('/batch/:batchId/pause')
  pauseBatchRepair(@Param('batchId') batchId: string) {
    this.logger.log(`Pausing batch repair: ${batchId}`);
    this.orchestrator.pauseBatchRepair(batchId);
    return { message: `Batch ${batchId} paused` };
  }

  @Post('/batch/:batchId/resume')
  async resumeBatchRepair(@Param('batchId') batchId: string) {
    this.logger.log(`Resuming batch repair: ${batchId}`);
    const batch = await this.orchestrator.resumeBatchRepair(batchId);
    return {
      batchId: batch.id,
      status: batch.status,
    };
  }

  @Get('/batch/:batchId')
  getBatchStatus(@Param('batchId') batchId: string) {
    const batch = this.orchestrator.getBatchStatus(batchId);
    if (!batch) {
      return { error: 'Batch not found' };
    }

    return {
      batchId: batch.id,
      status: batch.status,
      initiatedBy: batch.initiatedBy,
      initiatedAt: batch.initiatedAt,
      jobCount: batch.jobs.length,
      resultCount: batch.results.size,
      dryRun: batch.dryRun,
    };
  }

  @Get('/batch/:batchId/results')
  getBatchResults(@Param('batchId') batchId: string) {
    const results = this.orchestrator.getBatchResults(batchId);
    if (!results) {
      return { error: 'Batch not found' };
    }

    return Array.from(results.entries()).map(([jobId, report]) => ({
      jobId,
      status: report.status,
      mode: report.mode,
      counters: report.counters,
      steps: report.steps,
      error: report.error,
    }));
  }

  @Get('/batches')
  listBatches(@Body() body?: { actor?: string; status?: string }) {
    const batches = this.orchestrator.listBatches(body?.actor, body?.status);
    return batches.map((b) => ({
      batchId: b.id,
      status: b.status,
      initiatedBy: b.initiatedBy,
      initiatedAt: b.initiatedAt,
      jobCount: b.jobs.length,
      correlationId: b.correlationId,
    }));
  }

  @Get('/checkpoint/:runId')
  getCheckpoint(@Param('runId') runId: string) {
    const checkpoint = this.checkpointService.getCheckpoint(runId);
    if (!checkpoint) {
      return { error: 'Checkpoint not found' };
    }

    return checkpoint;
  }

  @Get('/history/job/:jobId')
  getJobRepairHistory(@Param('jobId') jobId: string) {
    const history = this.checkpointService.getRepairHistory(jobId);
    return {
      jobId,
      repairs: history.map((r) => ({
        runId: r.runId,
        status: r.status,
        mode: r.mode,
        counters: r.counters,
      })),
    };
  }

  @Get('/status')
  getOverallStatus() {
    const batches = this.orchestrator.listBatches();
    const hasInFlight = this.orchestrator.hasInFlightRepairs();

    return {
      hasInFlightRepairs: hasInFlight,
      totalBatches: batches.length,
      byStatus: batches.reduce(
        (acc, b) => {
          acc[b.status] = (acc[b.status] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      ),
      timestamp: new Date(),
    };
  }
}
