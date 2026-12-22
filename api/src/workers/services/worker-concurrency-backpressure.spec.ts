import { ForbiddenException } from '@nestjs/common';
import { JobType } from '../interfaces/job.interface';
import {
  DEFAULT_WORKER_CONCURRENCY,
  MAX_WORKER_CONCURRENCY,
  WorkerBackpressureException,
  WorkerConcurrencyCoordinator,
  computeWorkerBackoffMs,
  evaluateWorkerAdmission,
  resolveWorkerBackpressureConfig,
} from './worker-concurrency';
import { WorkerService } from './worker.service';
import { JobsController } from '../controllers/jobs.controller';

describe('WorkerConcurrencyCoordinator & WorkerService backpressure (#650)', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      'WORKER_CONCURRENCY',
      'WORKER_HIGH_WATERMARK_RATIO',
      'WORKER_BACKOFF_BASE_MS',
      'WORKER_BACKOFF_MAX_MS',
      'WORKER_FAILURE_THRESHOLD',
      'WORKER_CONCURRENCY_BACKPRESSURE',
      'WORKER_TYPE_CONCURRENCY_DATA_EXPORT',
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  describe('Normal Path', () => {
    it('resolves safe defaults and per-type concurrency caps from env', () => {
      const cfg = resolveWorkerBackpressureConfig({
        WORKER_CONCURRENCY: '4',
        WORKER_TYPE_CONCURRENCY_DATA_EXPORT: '2',
        WORKER_HIGH_WATERMARK_RATIO: '0.75',
      });
      expect(cfg.enabled).toBe(true);
      expect(cfg.maxConcurrency).toBe(4);
      expect(cfg.perTypeMaxConcurrency[JobType.DATA_EXPORT]).toBe(2);
      expect(cfg.highWatermarkRatio).toBe(0.75);

      const fallback = resolveWorkerBackpressureConfig({
        WORKER_CONCURRENCY: '-5',
        WORKER_HIGH_WATERMARK_RATIO: '2.5',
      });
      expect(fallback.maxConcurrency).toBe(DEFAULT_WORKER_CONCURRENCY);
      expect(fallback.highWatermarkRatio).toBe(0.8);
    });

    it('clamps worker concurrency to MAX_WORKER_CONCURRENCY', () => {
      const cfg = resolveWorkerBackpressureConfig({ WORKER_CONCURRENCY: '9999' });
      expect(cfg.maxConcurrency).toBe(MAX_WORKER_CONCURRENCY);
    });

    it('classifies normal, elevated, and saturated worker pressure accurately', async () => {
      const coordinator = new WorkerConcurrencyCoordinator({
        maxConcurrency: 4,
        highWatermarkRatio: 0.75,
      });

      expect(coordinator.getStats().pressureLevel).toBe('normal');
      expect(coordinator.tryAcquire(JobType.DATA_EXPORT)).toBe(true);
      expect(coordinator.tryAcquire(JobType.DATA_EXPORT)).toBe(true);
      expect(coordinator.getStats().pressureLevel).toBe('normal');

      expect(coordinator.tryAcquire(JobType.ORACLE_SYNC)).toBe(true); // 3/4 = 0.75
      expect(coordinator.getStats().pressureLevel).toBe('elevated');

      expect(coordinator.tryAcquire(JobType.COUPON_DISTRIBUTION)).toBe(true); // 4/4
      expect(coordinator.getStats().pressureLevel).toBe('saturated');
      expect(coordinator.getStats().availableSlots).toBe(0);

      // Next request is shed with backpressure
      expect(coordinator.tryAcquire(JobType.DATA_EXPORT)).toBe(false);
      expect(coordinator.getStats().shedCount).toBe(1);
    });

    it('drains in-flight jobs before stopping admission', async () => {
      const coordinator = new WorkerConcurrencyCoordinator({ maxConcurrency: 2 });
      let resolveTask!: () => void;
      const pending = coordinator.run(
        JobType.DATA_EXPORT,
        () => new Promise<string>((res) => { resolveTask = () => res('ok'); }),
      );

      const drainPromise = coordinator.drain(500);
      // New work is rejected while draining
      await expect(
        coordinator.run(JobType.DATA_EXPORT, async () => 'blocked'),
      ).rejects.toThrow(WorkerBackpressureException);

      resolveTask();
      expect(await pending).toBe('ok');
      expect(await drainPromise).toEqual({ drained: true, remainingInFlight: 0 });
    });
  });

  describe('Failure & Backpressure Paths', () => {
    it('enforces per-type concurrency cap even when global slots remain', async () => {
      const coordinator = new WorkerConcurrencyCoordinator({
        maxConcurrency: 4,
        perTypeMaxConcurrency: { [JobType.DATA_EXPORT]: 1 },
      });

      expect(coordinator.tryAcquire(JobType.DATA_EXPORT)).toBe(true);
      await expect(
        coordinator.run(JobType.DATA_EXPORT, async () => 'overflow'),
      ).rejects.toThrow(WorkerBackpressureException);

      // Uncapped job type can still use remaining global slots
      expect(coordinator.tryAcquire(JobType.COUPON_DISTRIBUTION)).toBe(true);
    });

    it('triggers bounded exponential cooldown backoff after consecutive failures and resets on success', () => {
      expect(computeWorkerBackoffMs(100, 1000, 2, 3)).toBe(0);
      expect(computeWorkerBackoffMs(100, 1000, 3, 3)).toBe(100);
      expect(computeWorkerBackoffMs(100, 1000, 5, 3)).toBe(400);
      expect(computeWorkerBackoffMs(100, 1000, 20, 3)).toBe(1000);

      const coordinator = new WorkerConcurrencyCoordinator({
        maxConcurrency: 2,
        failureThreshold: 2,
        backoffBaseMs: 200,
        backoffMaxMs: 2000,
      });

      const t0 = 1_000_000;
      expect(coordinator.tryAcquire(JobType.ORACLE_SYNC, t0)).toBe(true);
      coordinator.release(JobType.ORACLE_SYNC, false, t0);
      expect(coordinator.tryAcquire(JobType.ORACLE_SYNC, t0 + 10)).toBe(true);
      coordinator.release(JobType.ORACLE_SYNC, false, t0 + 10);

      // Cooldown active for 200ms
      expect(coordinator.tryAcquire(JobType.ORACLE_SYNC, t0 + 50)).toBe(false);
      // Admitted once cooldown expires, and resets on success
      expect(coordinator.tryAcquire(JobType.ORACLE_SYNC, t0 + 250)).toBe(true);
      coordinator.release(JobType.ORACLE_SYNC, true, t0 + 260);
      expect(coordinator.getStats().consecutiveFailures).toBe(0);
      expect(coordinator.getStats().backoffUntilMs).toBe(0);
    });

    it('disables adaptive throttling when WORKER_CONCURRENCY_BACKPRESSURE=off (rollback path)', () => {
      const cfg = resolveWorkerBackpressureConfig({
        WORKER_CONCURRENCY: '2',
        WORKER_CONCURRENCY_BACKPRESSURE: 'off',
        WORKER_TYPE_CONCURRENCY_DATA_EXPORT: '1',
      });
      const decision = evaluateWorkerAdmission(
        cfg,
        {
          inFlight: 1,
          inFlightByType: { [JobType.DATA_EXPORT]: 1 },
          paused: false,
          draining: false,
          backoffUntilMs: Date.now() + 60_000,
        },
        JobType.DATA_EXPORT,
      );
      expect(decision.admitted).toBe(true);
    });
  });

  describe('Retry & WorkerService Integration', () => {
    it('sheds new claims during WorkerService pause/drain and resumes cleanly', async () => {
      process.env.WORKER_CONCURRENCY = '2';
      process.env.WORKER_FAILURE_THRESHOLD = '2';
      process.env.WORKER_BACKOFF_BASE_MS = '100';

      let n = 0;
      const queue = {
        dequeue: jest.fn(async () => ({
          id: `job-${++n}`,
          type: JobType.DATA_EXPORT,
          correlationId: `corr-${n}`,
          payload: { data: {}, userId: 'u1' },
        })),
        markSuccess: jest.fn().mockResolvedValue(undefined),
        markFailure: jest.fn().mockResolvedValue(true),
      };
      const telemetry = { emit: jest.fn() };
      const worker = new WorkerService(queue as any, telemetry as any);
      worker.registerHandler(JobType.DATA_EXPORT, {
        handle: jest
          .fn()
          .mockRejectedValueOnce(new Error('transient-1'))
          .mockRejectedValueOnce(new Error('transient-2'))
          .mockResolvedValue({ ok: true }),
      });

      expect(await worker.processNextJob()).toBe(true);
      expect(await worker.processNextJob()).toBe(true);
      expect(worker.getBackpressureStats().consecutiveFailures).toBe(2);

      // Pause blocks new dequeues, resume allows recovery retry to succeed
      worker.pauseWorker({ id: 'ops-1', role: 'operator' });
      expect(await worker.processNextJob()).toBe(false);
      expect(queue.dequeue).toHaveBeenCalledTimes(2);

      worker.resumeWorker({ id: 'ops-1', role: 'operator' });
      expect(await worker.processNextJob()).toBe(true);
      expect(queue.markSuccess).toHaveBeenCalledTimes(1);
      expect(worker.getBackpressureStats().consecutiveFailures).toBe(0);

      const drained = await worker.drainAndStop(500);
      expect(drained).toEqual({ drained: true, remainingInFlight: 0 });
    });
  });

  describe('Authorization Path', () => {
    it('forbids unauthorized roles from pausing or resuming WorkerService', () => {
      const worker = new WorkerService({} as any, { emit: jest.fn() } as any);

      expect(() => worker.pauseWorker({ id: 'user-1', role: 'investor' })).toThrow(
        ForbiddenException,
      );
      expect(() => worker.resumeWorker({ id: 'user-1', role: 'auditor' })).toThrow(
        ForbiddenException,
      );

      expect(() => worker.pauseWorker({ id: 'admin-1', role: 'admin' })).not.toThrow();
      expect(worker.getBackpressureStats().paused).toBe(true);
      expect(() => worker.resumeWorker({ id: 'admin-1', role: 'settlement_admin' })).not.toThrow();
      expect(worker.getBackpressureStats().paused).toBe(false);
    });

    it('exposes worker status and admin-guarded pause/resume on JobsController', async () => {
      const worker = new WorkerService({} as any, { emit: jest.fn() } as any);
      const controller = new JobsController({} as any, worker);

      const status = await controller.getWorkerStatus();
      expect(status.maxConcurrency).toBe(1);
      expect(status.paused).toBe(false);

      const paused = await controller.pauseWorker({ user: { walletAddress: 'GADMIN', role: 'admin' } });
      expect(paused.paused).toBe(true);

      const resumed = await controller.resumeWorker({ user: { walletAddress: 'GADMIN', role: 'admin' } });
      expect(resumed.paused).toBe(false);
    });
  });
});
