import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { DeadLetterQueueService } from '../services/dead-letter-queue.service';
import {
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
      offset: Math.max(0, offset),
      limit: Math.min(limit, 500),
      jobType,
      correlationId,
      status: status as any,
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
    };

    return this.dlqService.listDeadLetters(options);
  }

  @Post('/:jobId/inspect')
  async inspectEntry(@Param('jobId') jobId: string) {
    this.logger.log(`Inspecting dead-letter entry: ${jobId}`);
    // In a real implementation, would look up the entry first
    return {
      message: 'Inspection queued',
      jobId,
    };
  }

  @Post('/retry')
  async retryEntries(@Body() request: DeadLetterRetryRequest) {
    this.logger.log(
      `Retrying ${request.jobIds.length} dead-letter entries`,
      request,
    );
    return this.dlqService.retryEntries(request);
  }

  @Post('/:jobId/retry')
  async retrySingleEntry(
    @Param('jobId') jobId: string,
    @Body() body?: { force?: boolean; remediation?: Record<string, any> },
  ) {
    const request: DeadLetterRetryRequest = {
      jobIds: [jobId],
      force: body?.force,
      remediationDetails: body?.remediation,
    };
    const results = await this.dlqService.retryEntries(request);
    return results[0];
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

  @Get('/stats')
  async getStats() {
    const page = await this.dlqService.listDeadLetters({
      offset: 0,
      limit: 1,
    });

    return {
      totalDeadLetters: page.total,
      timestamp: new Date(),
    };
  }
}
