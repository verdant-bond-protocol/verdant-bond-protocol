import { Module } from '@nestjs/common';
import { JobQueueService } from './services/job-queue.service';
import { WorkerService } from './services/worker.service';
import { JobsController } from './controllers/jobs.controller';
import { DeadLetterQueueService } from './services/dead-letter-queue.service';
import { DeadLetterQueueController } from './controllers/dead-letter-queue.controller';
import { WorkerCorrelationContextService } from './services/worker-correlation-context.service';

@Module({
  controllers: [JobsController, DeadLetterQueueController],
  providers: [
    JobQueueService,
    WorkerService,
    DeadLetterQueueService,
    WorkerCorrelationContextService,
  ],
  exports: [
    JobQueueService,
    WorkerService,
    DeadLetterQueueService,
    WorkerCorrelationContextService,
  ],
})
export class WorkersModule {}
