import { Test, TestingModule } from '@nestjs/testing';
import { RepairCheckpointService } from './repair-checkpoint.service';
import { TelemetryService } from '../common/services/telemetry.service';
import { CorrelationIdService } from '../common/services/correlation-id.service';
import { RepairJob, RepairStep } from './repair-tool.interface';

describe('RepairCheckpointService', () => {
  let service: RepairCheckpointService;
  let telemetry: jest.Mocked<TelemetryService>;
  let correlation: jest.Mocked<CorrelationIdService>;

  const mockStep: RepairStep = {
    id: 'step-1',
    description: 'Test repair step',
    inspect: jest.fn().mockResolvedValue(false),
    apply: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
  };

  const mockJob: RepairJob = {
    id: 'job-1',
    description: 'Test repair job',
    steps: [mockStep],
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RepairCheckpointService,
        {
          provide: TelemetryService,
          useValue: { recordMetric: jest.fn() },
        },
        {
          provide: CorrelationIdService,
          useValue: {
            getCurrentId: jest.fn().mockReturnValue('corr-123'),
            generateId: jest.fn().mockReturnValue('id-123'),
            getTraceInfo: jest.fn().mockReturnValue({
              correlationId: 'corr-123',
              traceChain: [],
              duration: 0,
            }),
          },
        },
      ],
    }).compile();

    service = module.get<RepairCheckpointService>(RepairCheckpointService);
    telemetry = module.get(TelemetryService) as jest.Mocked<TelemetryService>;
    correlation = module.get(CorrelationIdService) as jest.Mocked<CorrelationIdService>;
  });

  it('should create repair checkpoint', () => {
    const checkpoint = service.createCheckpoint(mockJob, {
      actor: 'operator-1',
      actorPermissions: ['ops:repair'],
    });

    expect(checkpoint.jobId).toEqual('job-1');
    expect(checkpoint.state).toEqual('planned');
    expect(checkpoint.steps.length).toEqual(1);
    expect(checkpoint.steps[0].state).toEqual('pending');
  });

  it('should execute repair steps', async () => {
    const checkpoint = service.createCheckpoint(mockJob, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    const report = await service.executeRepair(checkpoint, mockJob, {
      actor: 'operator-1',
      actorPermissions: [],
      dryRun: false,
    });

    expect(report.status).toEqual('completed');
    expect(report.counters.applied).toBeGreaterThanOrEqual(0);
    expect(mockStep.apply).toHaveBeenCalled();
  });

  it('should skip healthy steps', async () => {
    const healthyStep: RepairStep = {
      id: 'step-healthy',
      description: 'Already healthy',
      inspect: jest.fn().mockResolvedValue(true),
      apply: jest.fn().mockResolvedValue(undefined),
    };

    const job: RepairJob = {
      id: 'job-healthy',
      description: 'Health check job',
      steps: [healthyStep],
    };

    const checkpoint = service.createCheckpoint(job, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    const report = await service.executeRepair(checkpoint, job, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    expect(report.counters.skipped).toBe(1);
    expect(report.counters.applied).toBe(0);
  });

  it('should handle step failures gracefully', async () => {
    const failingStep: RepairStep = {
      id: 'step-fail',
      description: 'Failing step',
      inspect: jest.fn().mockResolvedValue(false),
      apply: jest
        .fn()
        .mockRejectedValue(new Error('Step failed')),
      rollback: jest.fn().mockResolvedValue(undefined),
    };

    const job: RepairJob = {
      id: 'job-fail',
      description: 'Failing job',
      steps: [failingStep],
    };

    const checkpoint = service.createCheckpoint(job, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    const report = await service.executeRepair(checkpoint, job, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    expect(report.status).toEqual('failed');
    expect(report.counters.failed).toBe(1);
  });

  it('should retrieve checkpoint by runId', () => {
    const checkpoint = service.createCheckpoint(mockJob, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    const retrieved = service.getCheckpoint(checkpoint.runId);
    expect(retrieved).not.toBeNull();
    expect(retrieved?.jobId).toEqual(mockJob.id);
  });

  it('should list checkpoints for a job', () => {
    service.createCheckpoint(mockJob, {
      actor: 'operator-1',
      actorPermissions: [],
    });
    service.createCheckpoint(mockJob, {
      actor: 'operator-2',
      actorPermissions: [],
    });

    const checkpoints = service.listCheckpointsForJob(mockJob.id);
    expect(checkpoints.length).toBeGreaterThanOrEqual(2);
  });

  it('should track repair history', async () => {
    const checkpoint = service.createCheckpoint(mockJob, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    await service.executeRepair(checkpoint, mockJob, {
      actor: 'operator-1',
      actorPermissions: [],
    });

    const history = service.getRepairHistory(mockJob.id);
    expect(history.length).toBeGreaterThan(0);
  });
});
