import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AuthenticatedRequest } from '../../common/interfaces/authenticated-request.interface';
import { DeadLetterQueueService } from '../services/dead-letter-queue.service';
import {
  DeadLetterActor,
  DeadLetterBatchInspectFilter,
  DeadLetterPageOptions,
  DeadLetterRetryRequest,
} from '../interfaces/dead-letter-queue.interface';

@Controller('api/admin/dead-letter-queue')
@UseGuards(AuthGuard('jwt'))
export class DeadLetterQueueController {
  private readonly logger = new Logger(DeadLetterQueueController.name);

  constructor(private readonly dlqService: DeadLetterQueueService) {}

  @Get('/')
  async list(
    @Query('offset') offset = 0,
    @Query('limit') limit = 50,
    @Query('jobType') jobType?: string,
    @Query('correlationId') correlationId?: string,
    @Query('status') status?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const options: DeadLetterPageOptions = {
      offset: Math.max(0, Number(offset) || 0),
      limit: Math.min(Math.max(1, Number(limit) || 50), 500),
      jobType,
      correlationId,
      status: status as DeadLetterPageOptions['status'],
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
    };

    return this.dlqService.listDeadLetters(options);
  }

  @Get('/stats')
  async getStats() {
    return {
      ...this.dlqService.getStats(),
      timestamp: new Date(),
    };
  }

  @Post('/inspect/batch')
  async batchInspect(
    @Body() filter: DeadLetterBatchInspectFilter,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.dlqService.batchInspect(filter ?? {}, this.actorFrom(req));
  }

  @Post('/retry/dry-run')
  async dryRunRetry(
    @Body() request: DeadLetterRetryRequest,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.dlqService.dryRunRetry(request, this.actorFrom(req));
  }

  @Post('/retry')
  async retryEntries(
    @Body() request: DeadLetterRetryRequest,
    @Req() req: AuthenticatedRequest,
  ) {
    this.logger.log(`Retrying ${request.jobIds.length} dead-letter entries`);
    return this.dlqService.retryEntries(request, this.actorFrom(req));
  }

  @Get('/:correlationId/trace')
  async getTraceView(@Param('correlationId') correlationId: string) {
    this.logger.log(`Fetching trace view for correlation: ${correlationId}`);
    return this.dlqService.listDeadLetters({
      offset: 0,
      limit: 1000,
      correlationId,
    });
  }

  @Get('/:jobId')
  async getEntry(
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.dlqService.getEntryByJobId(jobId, this.actorFrom(req));
  }

  @Post('/:jobId/inspect')
  async inspectEntry(
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    this.logger.log(`Inspecting dead-letter entry: ${jobId}`);
    return this.dlqService.inspectByJobId(jobId, this.actorFrom(req));
  }

  @Post('/:jobId/retry')
  async retrySingleEntry(
    @Param('jobId') jobId: string,
    @Body() body: { force?: boolean; dryRun?: boolean; remediation?: Record<string, any> } = {},
    @Req() req: AuthenticatedRequest,
  ) {
    const request: DeadLetterRetryRequest = {
      jobIds: [jobId],
      force: body?.force,
      dryRun: body?.dryRun,
      remediationDetails: body?.remediation,
    };
    const results = await this.dlqService.retryEntries(request, this.actorFrom(req));
    return results[0];
  }

  private actorFrom(req: AuthenticatedRequest): DeadLetterActor {
    return {
      id: req.user?.walletAddress ?? 'anonymous',
      roles: req.user?.roles,
      permissions: req.user?.permissions,
    };
  }
}
