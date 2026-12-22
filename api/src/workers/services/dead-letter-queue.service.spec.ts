import { ForbiddenException, NotFoundException } from '@nestjs/common';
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

  it('inspects by jobId with payload redaction and rejects missing jobs', async () => {
    const sensitiveJob: Job = {
      ...mockJob,
      id: 'job-sensitive',
      payload: {
        type: JobType.RECONCILIATION,
        data: { idempotencyKey: 'idem-1', apiKey: 'top-secret', bondId: 42 },
      },
    };
    await service.recordFailure(sensitiveJob, new Error('Connection timeout'));
    const inspected = await service.inspectByJobId('job-sensitive', {
      id: 'op-1',
      permissions: ['ops:read'],
    });
    expect(inspected.status).toBe('SAFE_TO_RETRY');
    expect(inspected.redactedPayload?.apiKey).toBe('[REDACTED]');
    expect(inspected.redactedPayload?.idempotencyKey).toBe('idem-1');
    await expect(
      service.inspectByJobId('missing-job', { id: 'op-1', permissions: ['ops:read'] }),
    ).rejects.toThrow(NotFoundException);
  });

  it('supports dry-run retry, blocks duplicate retries without force, and enforces authorization', async () => {
    jobQueue.enqueue.mockResolvedValue({ ...mockJob, id: 'job-requeued' });
    const idempotentJob: Job = {
      ...mockJob,
      id: 'job-safe',
      payload: { type: JobType.RECONCILIATION, data: { idempotencyKey: 'idem-safe' } },
    };
    await service.recordFailure(idempotentJob, new Error('Connection timeout'));
    await service.inspectByJobId('job-safe', { id: 'admin-1', roles: ['ADMIN'] });

    const dryRun = await service.dryRunRetry(
      { jobIds: ['job-safe', 'unknown-job'] },
      { id: 'reader-1', permissions: ['ops:read'] },
    );
    expect(dryRun[0].eligible).toBe(true);
    expect(dryRun[1].decision).toBe('NOT_FOUND');

    await expect(
      service.retryEntries({ jobIds: ['job-safe'] }, { id: 'reader-1', permissions: ['ops:read'] }),
    ).rejects.toThrow(ForbiddenException);

    const firstRetry = await service.retryEntries(
      { jobIds: ['job-safe'] },
      { id: 'op-1', permissions: ['ops:repair'] },
    );
    expect(firstRetry[0].status).toBe('QUEUED');

    const duplicateRetry = await service.retryEntries(
      { jobIds: ['job-safe'] },
      { id: 'op-1', permissions: ['ops:repair'] },
    );
    expect(duplicateRetry[0].status).toBe('REJECTED');
    expect(duplicateRetry[0].reason).toContain('already remediated');
  });
});
