/**
 * Deterministic replay tests for multi-actor mutations (#649).
 *
 * Uses ReplayScheduler + ChaosRedisClient + gatedClient so actor interleavings
 * are deterministic, reproducible by seed, and replayable from a recorded trace.
 *
 * Scenarios:
 *   1. Multi-actor reserve alert & pre-distribution readiness mutations
 *      (concurrent scanners, risk officer acknowledgment, unauthorized actor
 *      attempts, and treasury replenishment/override under Redis races).
 *   2. Multi-actor stuck-job recovery vs. active workers & late completions
 *      (recoverStuckJobs racing WorkerService.processNextJob, late markSuccess,
 *      fail-closed Redis write faults, and admin vs. non-admin authorization).
 *
 * Reproduce any seed deterministically:
 *   REPLAY_SEED=4005 npx jest src/test/replay/multi-actor-mutations.spec.ts
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { LiabilityReserveAlertService } from '../../bonds/liability-reserve-alert.service';
import { PreDistributionReserveAlertService } from '../../bonds/pre-distribution-reserve-alert.service';
import { JobQueueService } from '../../workers/services/job-queue.service';
import { WorkerService } from '../../workers/services/worker.service';
import { JobsController } from '../../workers/controllers/jobs.controller';
import { Job, JobStatus, JobType } from '../../workers/interfaces/job.interface';
import { ChaosRedisClient, chaosRedisService } from '../chaos.harness';
import { ReplayDivergenceError, ReplayMode, ReplayScheduler, gatedClient } from './replay-scheduler';

beforeAll(() => Logger.overrideLogger(false));

const SEEDS = process.env.REPLAY_SEED
  ? [Number(process.env.REPLAY_SEED)]
  : Array.from({ length: 20 }, (_, i) => 4000 + i);

const ADMIN_KEY = 'GADMINREPLAYTESTADMINREPLAYTESTADMINREPLAYTESTADMINREPLA';

let uuidCounter = 0;
let savedAdminKey: string | undefined;

beforeEach(() => {
  savedAdminKey = process.env.STELLAR_PUBLIC_KEY;
  process.env.STELLAR_PUBLIC_KEY = ADMIN_KEY;
  jest.useFakeTimers({ doNotFake: ['setImmediate'], now: 1_700_000_000_000 });
  uuidCounter = 0;
  jest
    .spyOn(crypto, 'randomUUID')
    .mockImplementation(() => `00000000-0000-4000-a000-${String(++uuidCounter).padStart(12, '0')}`);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllTimers();
  jest.useRealTimers();
  if (savedAdminKey === undefined) delete process.env.STELLAR_PUBLIC_KEY;
  else process.env.STELLAR_PUBLIC_KEY = savedAdminKey;
});

const failWithTrace = (seed: number, scheduler: ReplayScheduler, message: string): never => {
  throw new Error(`seed ${seed}: ${message}\nreplay trace: ${JSON.stringify(scheduler.trace)}`);
};

// ── Scenario 1: Multi-actor reserve alert & pre-distribution mutations ───────

async function reserveAlertMutationScenario(seed: number, mode: ReplayMode) {
  const store = new ChaosRedisClient();
  const scheduler = new ReplayScheduler(mode);
  const notifications = { createNotification: () => ({ id: 'n1' }) } as any;

  // Shared alert state coordinator backed by gated Redis clients per actor.
  const alertService = new LiabilityReserveAlertService(notifications, chaosRedisService(store));
  const serviceFor = (actor: string) =>
    new PreDistributionReserveAlertService(
      alertService,
      notifications,
      chaosRedisService(gatedClient(store, scheduler, actor)),
    );

  const scheduledAt = new Date(1_700_000_000_000 + 3_600_000).toISOString();
  const nowMs = 1_700_000_000_000;
  let invariantViolations = 0;

  scheduler.onStep = () => {
    const raw = store.peek('dist:reserve:readiness:77:1');
    if (!raw) return;
    const state = JSON.parse(raw);
    const req = BigInt(state.requiredAmount);
    const res = BigInt(state.availableReserves);
    const expectedShortfall = req > res ? req - res : 0n;
    if (BigInt(state.shortfall) !== expectedShortfall) invariantViolations++;
    if (state.coverageBps < 0 || state.coverageBps > 10000) invariantViolations++;
  };

  const scannerActor = (actor: string, reserves: bigint) => async () => {
    const svc = serviceFor(actor);
    await scheduler.gate(actor, 'scan-pre-check');
    return svc.evaluateScheduledDistribution(
      {
        bondId: 77,
        periodIndex: 1,
        scheduledAt,
        requiredAmount: 10_000_000n,
        availableReserves: reserves,
      },
      nowMs,
    );
  };

  const riskOfficerActor = async () => {
    const svc = serviceFor('risk-officer');
    await scheduler.gate('risk-officer', 'wait-active-alert');
    const active = await alertService.getActiveAlert(77);
    if (!active) return { outcome: 'no-active-alert' as const };
    try {
      await alertService.acknowledgeAlert(active.alertId, {
        actor: 'risk-officer-1',
        role: 'risk_officer',
        note: 'Verified deficit under review',
      });
      await svc.approveDeficitOverride(77, 1, {
        actor: 'risk-officer-1',
        role: 'risk_officer',
        reason: 'Pending escrow top-up',
      });
      return { outcome: 'overridden' as const };
    } catch (err) {
      if (
        err instanceof BadRequestException ||
        err instanceof ConflictException ||
        err instanceof ForbiddenException ||
        err instanceof NotFoundException
      ) {
        return { outcome: 'rejected' as const, reason: err.message };
      }
      throw err;
    }
  };

  const unauthorizedActor = async () => {
    const svc = serviceFor('unauth-investor');
    await scheduler.gate('unauth-investor', 'attempt-override');
    try {
      await svc.approveDeficitOverride(77, 1, {
        actor: 'mallory',
        role: 'investor',
        reason: 'unauthorized bypass',
      });
      return { outcome: 'unexpected-success' as const };
    } catch (err) {
      if (err instanceof ForbiddenException) {
        return { outcome: 'forbidden' as const };
      }
      throw err;
    }
  };

  const treasuryActor = async () => {
    const svc = serviceFor('treasury');
    await scheduler.gate('treasury', 'replenish');
    return svc.evaluateScheduledDistribution(
      {
        bondId: 77,
        periodIndex: 1,
        scheduledAt,
        requiredAmount: 10_000_000n,
        availableReserves: 10_500_000n,
      },
      nowMs + 1_000,
    );
  };

  const outcomes = await scheduler.run<any>({
    'scanner-a': scannerActor('scanner-a', 8_500_000n),
    'scanner-b': scannerActor('scanner-b', 7_500_000n),
    'risk-officer': riskOfficerActor,
    'unauth-investor': unauthorizedActor,
    treasury: treasuryActor,
  });

  return { store, scheduler, alertService, outcomes, invariantViolations };
}

describe('replay: multi-actor reserve alert & readiness mutations (#649)', () => {
  it.each(SEEDS)(
    'seed %i: concurrent scanners, officer override, unauth denial, and replenishment preserve invariants',
    async (seed) => {
      const { store, scheduler, outcomes, invariantViolations } =
        await reserveAlertMutationScenario(seed, { seed });

      for (const [actor, outcome] of Object.entries(outcomes)) {
        if (outcome.kind !== 'ok') {
          failWithTrace(seed, scheduler, `${actor} failed: ${String((outcome as any).error)}`);
        }
      }
      if (invariantViolations !== 0) {
        failWithTrace(seed, scheduler, `detected ${invariantViolations} financial invariant violations`);
      }

      // Authorization path: unauthorized investor MUST always be forbidden.
      expect(outcomes['unauth-investor']).toEqual({
        kind: 'ok',
        value: { outcome: 'forbidden' },
      });

      const finalRaw = store.peek('dist:reserve:readiness:77:1');
      expect(finalRaw).not.toBeNull();
      const finalState = JSON.parse(finalRaw!);
      expect(BigInt(finalState.shortfall)).toBeGreaterThanOrEqual(0n);
      expect(finalState.coverageBps).toBeGreaterThanOrEqual(0);
      expect(finalState.coverageBps).toBeLessThanOrEqual(10000);
    },
  );
});

// ── Scenario 2: Multi-actor stuck-job recovery vs. live/late workers ─────────

async function stuckRecoveryScenario(seed: number, mode: ReplayMode) {
  const store = new ChaosRedisClient();
  const scheduler = new ReplayScheduler(mode);
  const telemetry = { emit: () => undefined } as any;

  // Seed one job stuck in PROCESSING with an expired processing lock.
  const seedQueue = new JobQueueService(chaosRedisService(store));
  const stuckJob = await seedQueue.enqueue(
    { type: JobType.DATA_EXPORT, data: { report: 'stuck' }, userId: 'alice' },
    3,
  );
  const claimed = await seedQueue.dequeue();
  expect(claimed?.id).toBe(stuckJob.id);
  // Simulate lock expiration and stale startedAt (10 minutes ago).
  await store.del(`job:processing:${stuckJob.id}`);
  const stale = JSON.parse(store.peek(`job:${stuckJob.id}`)!) as Job;
  stale.startedAt = new Date(1_700_000_000_000 - 600_000);
  await store.set(`job:${stuckJob.id}`, JSON.stringify(stale));

  const activeExecutions = new Set<string>();
  let doubleExecutions = 0;

  const queueFor = (actor: string) =>
    new JobQueueService(chaosRedisService(gatedClient(store, scheduler, actor)));

  const sweeperActor = (actor: string) => async () => {
    const q = queueFor(actor);
    return q.recoverStuckJobs({
      now: 1_700_000_000_000,
      olderThanMs: 300_000,
      actor,
    });
  };

  const workerActor = (actor: string) => async () => {
    const q = queueFor(actor);
    const worker = new WorkerService(q, telemetry);
    const origDequeue = q.dequeue.bind(q);
    q.dequeue = async () => {
      const job = await origDequeue();
      if (job) {
        if (activeExecutions.has(job.id)) doubleExecutions++;
        activeExecutions.add(job.id);
      }
      return job;
    };
    const origSuccess = q.markSuccess.bind(q);
    q.markSuccess = async (id, res) => {
      activeExecutions.delete(id);
      return origSuccess(id, res);
    };
    const origFailure = q.markFailure.bind(q);
    q.markFailure = async (id, err) => {
      activeExecutions.delete(id);
      return origFailure(id, err);
    };

    worker.registerHandler(JobType.DATA_EXPORT, {
      handle: async () => {
        await scheduler.gate(actor, 'handler');
        return { recovered: true };
      },
    });

    for (let i = 0; i < 3; i++) {
      await worker.processNextJob();
    }
    return { drained: true };
  };

  const outcomes = await scheduler.run<any>({
    'sweeper-1': sweeperActor('sweeper-1'),
    'sweeper-2': sweeperActor('sweeper-2'),
    'worker-1': workerActor('worker-1'),
    'worker-2': workerActor('worker-2'),
  });

  return { store, scheduler, stuckJob, outcomes, doubleExecutions };
}

describe('replay: multi-actor stuck-job recovery & worker mutations (#649)', () => {
  it.each(SEEDS.slice(0, 15))(
    'seed %i: racing sweepers and workers never double-execute and converge cleanly',
    async (seed) => {
      const { store, scheduler, stuckJob, outcomes, doubleExecutions } =
        await stuckRecoveryScenario(seed, { seed });

      for (const [actor, outcome] of Object.entries(outcomes)) {
        if (outcome.kind !== 'ok') {
          failWithTrace(seed, scheduler, `${actor} failed: ${String((outcome as any).error)}`);
        }
      }
      if (doubleExecutions !== 0) {
        failWithTrace(seed, scheduler, `stuck job double-executed ${doubleExecutions} times`);
      }

      const finalJob = JSON.parse(store.peek(`job:${stuckJob.id}`)!) as Job;
      expect([JobStatus.PENDING, JobStatus.SUCCESS]).toContain(finalJob.status);
    },
  );

  it('failure path: Redis write failure during stuck recovery leaves claim locked and fails closed', async () => {
    const store = new ChaosRedisClient();
    const scheduler = new ReplayScheduler({ seed: 4007 });
    const seedQueue = new JobQueueService(chaosRedisService(store));
    const job = await seedQueue.enqueue({ type: JobType.DATA_EXPORT, data: {}, userId: 'bob' });
    await seedQueue.dequeue();
    await store.del(`job:processing:${job.id}`);
    const stale = JSON.parse(store.peek(`job:${job.id}`)!) as Job;
    stale.startedAt = new Date(1_700_000_000_000 - 600_000);
    await store.set(`job:${job.id}`, JSON.stringify(stale));

    // Fail the job persist write during recoverStuckJobs
    store.plan = (op, key) => (op === 'set' && key === `job:${job.id}` ? 'fail' : undefined);

    const sweeper = new JobQueueService(chaosRedisService(gatedClient(store, scheduler, 'sweeper')));
    const outcomes = await scheduler.run({
      sweeper: () => sweeper.recoverStuckJobs({ now: 1_700_000_000_000, olderThanMs: 300_000, actor: 'ops' }),
    });

    expect(outcomes.sweeper.kind).toBe('ok');
    const result = (outcomes.sweeper as { kind: 'ok'; value: any }).value;
    expect(result.recovered).toEqual([]);
    // Job remains PROCESSING (not double-recovered) and lock stays held until TTL.
    expect((JSON.parse(store.peek(`job:${job.id}`)!) as Job).status).toBe(JobStatus.PROCESSING);
    expect(store.peek(`job:processing:${job.id}`)).not.toBeNull();
  });

  it('authorization path: concurrent non-admin callers on JobsController cannot enqueue privileged jobs', async () => {
    const store = new ChaosRedisClient();
    const scheduler = new ReplayScheduler({ seed: 4011 });

    const callAs = (actor: string, wallet: string, type: JobType) => async () => {
      const controller = new JobsController(
        new JobQueueService(chaosRedisService(gatedClient(store, scheduler, actor))),
      );
      return controller.enqueueJob({ type, data: {} }, { user: { walletAddress: wallet } });
    };

    const outcomes = await scheduler.run({
      'attacker-1': callAs('attacker-1', 'GUSER_A', JobType.COUPON_DISTRIBUTION),
      'attacker-2': callAs('attacker-2', 'GUSER_B', JobType.ORACLE_SYNC),
      admin: callAs('admin', ADMIN_KEY, JobType.COUPON_DISTRIBUTION),
    });

    expect(outcomes['attacker-1'].kind).toBe('error');
    expect((outcomes['attacker-1'] as { kind: 'error'; error: unknown }).error).toBeInstanceOf(
      ForbiddenException,
    );
    expect(outcomes['attacker-2'].kind).toBe('error');
    expect((outcomes['attacker-2'] as { kind: 'error'; error: unknown }).error).toBeInstanceOf(
      ForbiddenException,
    );
    expect(outcomes.admin.kind).toBe('ok');
    expect(store.members('job:queue')).toHaveLength(1);
  });
});

// ── Determinism & Divergence Verification ────────────────────────────────────

describe('replay determinism & divergence detection (#649)', () => {
  const reset = () => {
    uuidCounter = 0;
    jest.setSystemTime(1_700_000_000_000);
  };

  it('reproduces identical trace and Redis snapshot for the same seed and replays from trace', async () => {
    const first = await reserveAlertMutationScenario(4003, { seed: 4003 });
    reset();
    const second = await reserveAlertMutationScenario(4003, { seed: 4003 });
    expect(second.scheduler.trace).toEqual(first.scheduler.trace);
    expect(second.store.snapshot()).toEqual(first.store.snapshot());

    reset();
    const replayed = await reserveAlertMutationScenario(4003, { trace: first.scheduler.trace });
    expect(replayed.scheduler.trace).toEqual(first.scheduler.trace);
    expect(replayed.store.snapshot()).toEqual(first.store.snapshot());
  });

  it('fails loudly with ReplayDivergenceError when a recorded trace diverges', async () => {
    const recorded = await stuckRecoveryScenario(4009, { seed: 4009 });
    reset();
    const tampered = [...recorded.scheduler.trace];
    tampered[1] = 'missing-actor#1:set';
    await expect(stuckRecoveryScenario(4009, { trace: tampered })).rejects.toBeInstanceOf(
      ReplayDivergenceError,
    );
  });
});
