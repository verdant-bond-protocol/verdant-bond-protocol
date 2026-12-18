import { Test, TestingModule } from '@nestjs/testing';
import { DeadLetterQueueService } from './dead-letter-queue.service';
import { TelemetryService } from '../../common/services/telemetry.service';
import { JobQueueService } from './job-queue.service';
import { Job, JobStatus, JobType } from '../interfaces/job.interface';

describe('DeadLetterQueueService', () => {
  let service: DeadLetterQueueService;
  let telemetry: jest.Mocked<TelemetryService>;
  let jobQueue: jest.Mocked<JobQueueService>;

  const mockJob: Job = {
    id: 'job-1',
    type: JobType.RECONCILIATION,
    status: JobStatus.DEAD_LETTER,
    payload: { type: JobType.RECONCILIATION, data: { test: true } },
    retries: 3,
    maxRetries: 3,
    correlationId: 'corr-123',
    createdAt: new Date(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeadLetterQueueService,
        {
          provide: TelemetryService,
          useValue: { recordMetric: jest.fn() },
        },
        {
          provide: JobQueueService,
          useValue: { enqueue: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<DeadLetterQueueService>(DeadLetterQueueService);
    telemetry = module.get(TelemetryService) as jest.Mocked<TelemetryService>;
    jobQueue = module.get(JobQueueService) as jest.Mocked<JobQueueService>;
  });

  it('should record job failure', async () => {
    const error = new Error('Network timeout');
    const entry = await service.recordFailure(mockJob, error);
    expect(entry.jobId).toEqual('job-1');
    expect(entry.error).toEqual('Network timeout');
    expect(entry.retryDecision).toEqual('PENDING');
  });

  it('should classify transient errors correctly', async () => {
    const timeoutJob = { ...mockJob };
    const timeoutError = new Error('Connection timeout');
    const entry = await service.recordFailure(timeoutJob, timeoutError);
    const result = await service.inspectEntry(entry);
    expect(result.analysis.isTransient).toBe(true);
  });

  it('should identify unsafe errors', async () => {
    const authJob = { ...mockJob };
    const authError = new Error('Unauthorized access');
    const entry = await service.recordFailure(authJob, authError);
    const result = await service.inspectEntry(entry);
    expect(result.status).toEqual('UNSAFE');
  });

  it('should list dead-letter entries with pagination', async () => {
    const error = new Error('Test error');
    await service.recordFailure(mockJob, error);
    const page = await service.listDeadLetters({
      offset: 0,
      limit: 10,
    });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.total).toBeGreaterThan(0);
  });

  it('should filter by correlation ID', async () => {
    const error = new Error('Test error');
    await service.recordFailure(mockJob, error);
    const page = await service.listDeadLetters({
      offset: 0,
      limit: 10,
      correlationId: 'corr-123',
    });
    expect(page.items[0]?.correlationId).toEqual('corr-123');
  });

  it('should retry safe entries', async () => {
    jobQueue.enqueue.mockResolvedValue({ ...mockJob, id: 'job-2' });
    const error = new Error('Connection timeout');
    const entry = await service.recordFailure(mockJob, error);
    await service.inspectEntry(entry);
    const results = await service.retryEntries({
      jobIds: [mockJob.id],
      force: true,
    });
    expect(results[0].status).toBe('QUEUED');
  });
});
