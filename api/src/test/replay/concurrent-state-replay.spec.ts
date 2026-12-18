/**
 * Deterministic replay tests for concurrent state changes (#698).
 *
 * Reuses the existing ReplayScheduler and ChaosRedisClient harness without
 * duplicating scheduler plumbing, extending deterministic interleaving tests to:
 *
 *  1. Concurrent job lifecycle & recovery state transitions
 *     (`PENDING -> PROCESSING -> DEAD_LETTER -> recoverDeadLetter -> SUCCESS`),
 *     idempotent concurrent enqueue deduplication, fail-closed Redis write faults,
 *     and admin vs non-admin authorization boundaries under interleaving.
 *  2. Concurrent ImportPipelineService state transitions (`previewed -> committing
 *     -> committed | partially_committed -> rolling_back -> rolled_back`) under
 *     racing operators, external state drift, transient failures, and retries.
 *
 * Reproduce any seed deterministically:
 *   REPLAY_SEED=3005 npx jest src/test/replay/concurrent-state-replay.spec.ts
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { JobQueueService } from '../../workers/services/job-queue.service';
import { WorkerService } from '../../workers/services/worker.service';
import { JobsController } from '../../workers/controllers/jobs.controller';
import { Job, JobStatus, JobType } from '../../workers/interfaces/job.interface';
import { ImportPipelineError, ImportPipelineService } from '../../imports/import-pipeline.service';
import {
  ImportSink,
  ImportTraceEntry,
  NormalizedImportRow,
  QuarantineCode,
  RawImportRow,
  SinkInspection,
} from '../../imports/import.interface';
import { ChaosRedisClient, chaosRedisService, seededRandom } from '../chaos.harness';
import { ReplayDivergenceError, ReplayMode, ReplayScheduler, gatedClient } from './replay-scheduler';

beforeAll(() => Logger.overrideLogger(false));

const SEEDS = process.env.REPLAY_SEED
  ? [Number(process.env.REPLAY_SEED)]
  : Array.from({ length: 20 }, (_, i) => 3000 + i);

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
    .mockImplementation(() => `00000000-0000-4000-9000-${String(++uuidCounter).padStart(12, '0')}`);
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

// ── Scenario 1: Concurrent job lifecycle & dead-letter recovery state changes ─

async function recoveryStateScenario(seed: number, mode: ReplayMode) {
  const store = new ChaosRedisClient();
  const scheduler = new ReplayScheduler(mode);
  const telemetry = { emit: () => undefined } as any;

  // Seed one job in DEAD_LETTER state before concurrent actors race.
  const seedQueue = new JobQueueService(chaosRedisService(store));
  const deadJob = await seedQueue.enqueue(
    { type: JobType.DATA_EXPORT, data: { report: 'q1' }, userId: 'alice' },
    1,
  );
  await seedQueue.markFailure(deadJob.id, 'initial upstream timeout');

  const activeWorkers = new Set<string>();
  const terminalSeen = new Set<string>();
  let concurrentExecutions = 0;
  let regressedFromSuccess = 0;

  const queueFor = (actor: string) => new JobQueueService(chaosRedisService(gatedClient(store, scheduler, actor)));

  scheduler.onStep = () => {
    const raw = store.peek(`job:${deadJob.id}`);
    if (!raw) return;
    const job = JSON.parse(raw) as Job;
    if (job.status === JobStatus.SUCCESS) {
      terminalSeen.add(job.id);
    } else if (terminalSeen.has(job.id)) {
      regressedFromSuccess++;
    }
  };

  const recoverActor = (actor: string) => async () => {
    const q = queueFor(actor);
    try {
      const recovered = await q.recoverDeadLetter(deadJob.id, { actor, resetRetries: true, maxRetries: 2 });
      return { outcome: 'recovered' as const, jobId: recovered.id };
    } catch (error) {
      if (error instanceof ConflictException || error instanceof BadRequestException) {
        return { outcome: 'rejected' as const, reason: error.message };
      }
      throw error;
    }
  };

  const workerActor = (actor: string) => async () => {
    const q = queueFor(actor);
    const worker = new WorkerService(q, telemetry);
    const origDequeue = q.dequeue.bind(q);
    q.dequeue = async () => {
      const claimed = await origDequeue();
      if (claimed) {
        if (activeWorkers.has(claimed.id)) concurrentExecutions++;
        activeWorkers.add(claimed.id);
      }
      return claimed;
    };
    const origSuccess = q.markSuccess.bind(q);
    q.markSuccess = async (id, res) => {
      activeWorkers.delete(id);
      return origSuccess(id, res);
    };
    const origFailure = q.markFailure.bind(q);
    q.markFailure = async (id, err) => {
      activeWorkers.delete(id);
      return origFailure(id, err);
    };

    worker.registerHandler(JobType.DATA_EXPORT, {
      handle: async () => {
        await scheduler.gate(actor, 'handler');
        return { exported: true };
      },
    });

    for (let i = 0; i < 4; i++) {
      await worker.processNextJob();
    }
    return { outcome: 'drained' as const };
  };

  const outcomes = await scheduler.run<{ outcome: string; jobId?: string; reason?: string }>({
    'ops-1': recoverActor('ops-1'),
    'ops-2': recoverActor('ops-2'),
    'worker-a': workerActor('worker-a'),
    'worker-b': workerActor('worker-b'),
  });

  return { store, scheduler, deadJob, outcomes, concurrentExecutions, regressedFromSuccess };
}

describe('replay: concurrent job recovery & state transitions (#698)', () => {
  it.each(SEEDS)(
    'seed %i: exactly one dead-letter recovery wins, zero overlap, monotonic terminal state',
    async (seed) => {
      const { store, scheduler, deadJob, outcomes, concurrentExecutions, regressedFromSuccess } =
        await recoveryStateScenario(seed, { seed });

      for (const [actor, outcome] of Object.entries(outcomes)) {
        if (outcome.kind !== 'ok') {
          failWithTrace(seed, scheduler, `${actor} failed: ${String((outcome as any).error)}`);
        }
      }
      if (concurrentExecutions !== 0) {
        failWithTrace(seed, scheduler, `job ran concurrently on ${concurrentExecutions} overlapping workers`);
      }
      if (regressedFromSuccess !== 0) {
        failWithTrace(seed, scheduler, `SUCCESS job regressed ${regressedFromSuccess} times`);
      }

      const opsResults = [outcomes['ops-1'], outcomes['ops-2']].map(
        (o) => (o as { kind: 'ok'; value: { outcome: string } }).value.outcome,
      );
      expect(opsResults.filter((r) => r === 'recovered')).toHaveLength(1);
      expect(opsResults.filter((r) => r === 'rejected')).toHaveLength(1);

      const finalJob = JSON.parse(store.peek(`job:${deadJob.id}`)!) as Job;
      expect(finalJob.recoveryAttempts).toBe(1);
      expect([JobStatus.PENDING, JobStatus.SUCCESS]).toContain(finalJob.status);
      expect(store.members('job:dead-letter')).not.toContain(deadJob.id);
      expect(store.peek('job:recovery:lock')).toBeNull();
    },
  );

  it('retry path: concurrent duplicate enqueues with shared idempotencyKey persist exactly one job', async () => {
    for (const seed of SEEDS.slice(0, 8)) {
      const store = new ChaosRedisClient();
      const scheduler = new ReplayScheduler({ seed });
      const makeSubmitter = (actor: string) => async () => {
        const q = new JobQueueService(chaosRedisService(gatedClient(store, scheduler, actor)));
        return q.enqueue({
          type: JobType.DATA_EXPORT,
          data: { snapshot: '2026-Q4' },
          userId: 'alice',
          idempotencyKey: 'export-dedup-key-698',
        });
      };

      const outcomes = await scheduler.run({
        'sub-1': makeSubmitter('sub-1'),
        'sub-2': makeSubmitter('sub-2'),
        'sub-3': makeSubmitter('sub-3'),
        'sub-4': makeSubmitter('sub-4'),
      });

      const resolvedIds = new Set<string>();
      for (const outcome of Object.values(outcomes)) {
        // Under tight race before job body write completes, a loser may receive
        // fail-closed 503 and retry; any ok outcome MUST return the single job id.
        if (outcome.kind === 'ok') {
          resolvedIds.add(outcome.value.id);
        } else if (outcome.kind === 'error') {
          expect(outcome.error).toBeInstanceOf(ServiceUnavailableException);
        } else {
          failWithTrace(seed, scheduler, 'submitter hung during idempotent enqueue');
        }
      }
      expect(resolvedIds.size).toBe(1);
      const persistedJobs = Object.keys(store.snapshot()).filter((k) => /^job:[0-9a-f-]{36}$/.test(k));
      expect(persistedJobs).toHaveLength(1);
    }
  });

  it('failure path: Redis write failure during dead-letter recovery fails closed and preserves dead-letter entry', async () => {
    const store = new ChaosRedisClient();
    const scheduler = new ReplayScheduler({ seed: 3007 });
    const seedQueue = new JobQueueService(chaosRedisService(store));
    const job = await seedQueue.enqueue({ type: JobType.DATA_EXPORT, data: {}, userId: 'bob' }, 1);
    await seedQueue.markFailure(job.id, 'fatal');

    // Fail the job-record persist write during recovery while allowing the lock set.
    store.plan = (op, key) => (op === 'set' && key === `job:${job.id}` ? 'fail' : undefined);

    const ops = new JobQueueService(chaosRedisService(gatedClient(store, scheduler, 'ops')));
    const outcomes = await scheduler.run({
      ops: () => ops.recoverDeadLetter(job.id, { actor: 'ops' }),
    });

    expect(outcomes.ops.kind).toBe('error');
    expect((outcomes.ops as { kind: 'error'; error: unknown }).error).toBeInstanceOf(ServiceUnavailableException);
    expect(store.members('job:dead-letter')).toContain(job.id);
    expect((JSON.parse(store.peek(`job:${job.id}`)!) as Job).status).toBe(JobStatus.DEAD_LETTER);
    expect(store.peek('job:recovery:lock')).toBeNull();
  });

  it('authorization path: concurrent non-admin privileged job enqueues always fail with 403 and zero state change', async () => {
    const store = new ChaosRedisClient();
    const scheduler = new ReplayScheduler({ seed: 3011 });

    const callAs = (actor: string, wallet: string, type: JobType) => async () => {
      const controller = new JobsController(new JobQueueService(chaosRedisService(gatedClient(store, scheduler, actor))));
      return controller.enqueueJob({ type, data: {} }, { user: { walletAddress: wallet } });
    };

    const outcomes = await scheduler.run({
      'unauth-1': callAs('unauth-1', 'GUSER_ONE', JobType.RECONCILIATION),
      'unauth-2': callAs('unauth-2', 'GUSER_TWO', JobType.COUPON_DISTRIBUTION),
      admin: callAs('admin', ADMIN_KEY, JobType.RECONCILIATION),
    });

    expect(outcomes['unauth-1'].kind).toBe('error');
    expect((outcomes['unauth-1'] as { kind: 'error'; error: unknown }).error).toBeInstanceOf(ForbiddenException);
    expect(outcomes['unauth-2'].kind).toBe('error');
    expect((outcomes['unauth-2'] as { kind: 'error'; error: unknown }).error).toBeInstanceOf(ForbiddenException);
    expect(outcomes.admin.kind).toBe('ok');
    expect(store.members('job:queue')).toHaveLength(1);
    expect(store.members('job:queue:type:reconciliation')).toHaveLength(1);
    expect(store.members('job:queue:type:coupon_distribution')).toHaveLength(0);
  });
});

// ── Scenario 2: Concurrent ImportPipelineService state changes ───────────────

class GatedMemorySink implements ImportSink {
  readonly kind = 'kyc_attestation' as const;
  readonly fields = ['id', 'value'] as const;
  readonly state = new Map<string, Record<string, unknown>>();
  readonly applyCounts = new Map<string, number>();
  transientFailureKey?: string;
  private transientFailedOnce = false;

  constructor(public scheduler: ReplayScheduler) {}

  normalize(row: RawImportRow): { row: NormalizedImportRow | null; reasons: any[] } {
    return { row: { id: String(row.id), value: String(row.value) }, reasons: [] };
  }

  keyOf(row: NormalizedImportRow): string {
    return String(row.id);
  }

  async inspect(row: NormalizedImportRow): Promise<SinkInspection> {
    const key = this.keyOf(row);
    const before = this.state.get(key) ?? null;
    const after = { value: row.value };
    return {
      key,
      action: before ? 'update' : 'create',
      before: before ? { ...before } : null,
      after,
      reviewReasons: [],
    };
  }

  async current(key: string): Promise<Record<string, unknown> | null> {
    await this.scheduler.gate(`sink:${key}`, 'current');
    const v = this.state.get(key);
    return v ? { ...v } : null;
  }

  async apply(
    row: NormalizedImportRow,
    ctx: { batchId: string; rowIndex: number; fingerprint: string; actor: string },
  ): Promise<Record<string, unknown>> {
    const key = this.keyOf(row);
    await this.scheduler.gate(ctx.actor, `apply:${key}`);
    if (this.transientFailureKey === key && !this.transientFailedOnce) {
      this.transientFailedOnce = true;
      throw new Error('simulated transient store timeout');
    }
    this.applyCounts.set(key, (this.applyCounts.get(key) ?? 0) + 1);
    const next = { value: row.value };
    this.state.set(key, next);
    return { ...next };
  }

  async revert(entry: ImportTraceEntry, ctx: { actor: string }): Promise<void> {
    await this.scheduler.gate(ctx.actor, `revert:${entry.key}`);
    if (entry.before === null) this.state.delete(entry.key);
    else this.state.set(entry.key, { ...entry.before });
  }
}

describe('replay: concurrent import batch state transitions (#698)', () => {
  it.each(SEEDS.slice(0, 12))(
    'seed %i: racing commit/rollback/discard preserves single-writer state-machine exclusion',
    async (seed) => {
      const scheduler = new ReplayScheduler({ seed });
      const sink = new GatedMemorySink(scheduler);
      const pipeline = new ImportPipelineService(sink as any);
      const batch = await pipeline.preview({
        kind: 'kyc_attestation',
        format: 'json',
        rows: [
          { id: 'rec-1', value: 'verified' },
          { id: 'rec-2', value: 'accredited' },
        ],
        actor: 'ops-1',
      });

      const attempt = (fn: () => Promise<unknown>) => async () => {
        try {
          await fn();
          return 'ok';
        } catch (err) {
          if (err instanceof ImportPipelineError) return err.code;
          throw err;
        }
      };

      const outcomes = await scheduler.run({
        'commit-a': attempt(() => pipeline.commit(batch.id, { previewHash: batch.previewHash, actor: 'ops-a' })),
        'commit-b': attempt(() => pipeline.commit(batch.id, { previewHash: batch.previewHash, actor: 'ops-b' })),
        discard: attempt(() => pipeline.discard(batch.id, 'ops-c')),
      });

      const statuses = Object.values(outcomes).map((o) => {
        if (o.kind !== 'ok') {
          return failWithTrace(seed, scheduler, 'unexpected error in import race');
        }
        return o.value;
      });
      // Exactly one state transition may win; the others fail closed with INVALID_STATE.
      expect(statuses.filter((s) => s === 'ok')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'INVALID_STATE')).toHaveLength(2);

      const finalBatch = pipeline.get(batch.id);
      if (finalBatch.status === 'committed') {
        expect(sink.applyCounts.get('rec-1')).toBe(1);
        expect(sink.applyCounts.get('rec-2')).toBe(1);
      } else {
        expect(finalBatch.status).toBe('discarded');
        expect(sink.state.size).toBe(0);
      }
    },
  );

  it('concurrent external drift + transient failure quarantines drifted row and retries cleanly without double-apply', async () => {
    const scheduler = new ReplayScheduler({ seed: 3015 });
    const sink = new GatedMemorySink(scheduler);
    sink.transientFailureKey = 'rec-2';
    const pipeline = new ImportPipelineService(sink as any);

    const batch = await pipeline.preview({
      kind: 'kyc_attestation',
      format: 'json',
      rows: [
        { id: 'rec-1', value: 'v1' },
        { id: 'rec-2', value: 'v2' },
        { id: 'rec-3', value: 'v3' },
      ],
      actor: 'ops-1',
    });

    // External concurrent writer modifies rec-3 after preview, while rec-2 hits a transient fault.
    const firstPass = await scheduler.run<unknown>({
      committer: () => pipeline.commit(batch.id, { previewHash: batch.previewHash, actor: 'ops-1' }),
      externalWriter: async () => {
        await scheduler.gate('external', 'mutate:rec-3');
        sink.state.set('rec-3', { value: 'external-override' });
        return 'mutated';
      },
    });

    expect(firstPass.committer.kind).toBe('ok');
    const partial = (firstPass.committer as { kind: 'ok'; value: any }).value;
    expect(partial.status).toBe('partially_committed');
    expect(sink.applyCounts.get('rec-1')).toBe(1);

    // Retry resumes after rec-1 without re-applying it, succeeds on rec-2, and quarantines rec-3 as STATE_DRIFT.
    const retryScheduler = new ReplayScheduler({ seed: 3016 });
    sink.scheduler = retryScheduler;
    const retryOutcome = await retryScheduler.run<unknown>({
      retrier: () => pipeline.commit(batch.id, { previewHash: batch.previewHash, actor: 'ops-1' }),
    });
    expect(retryOutcome.retrier.kind).toBe('ok');
    const completed = pipeline.get(batch.id);
    expect(completed.status).toBe('committed');
    expect(sink.applyCounts.get('rec-1')).toBe(1); // never double-applied
    expect(sink.applyCounts.get('rec-2')).toBe(1);
    expect(sink.state.get('rec-3')).toEqual({ value: 'external-override' }); // never clobbered
    const row3 = completed.rows.find((r) => r.key === 'rec-3')!;
    expect(row3.verdict).toBe('quarantined');
    expect(row3.reasons.some((r) => r.code === QuarantineCode.STATE_DRIFT)).toBe(true);
  });
});

// ── Determinism & Divergence Verification ────────────────────────────────────

describe('replay determinism & divergence detection (#698)', () => {
  const reset = () => {
    uuidCounter = 0;
    jest.setSystemTime(1_700_000_000_000);
  };

  it('reproduces identical trace and Redis snapshot for the same seed and replays from trace', async () => {
    const first = await recoveryStateScenario(3004, { seed: 3004 });
    reset();
    const second = await recoveryStateScenario(3004, { seed: 3004 });
    expect(second.scheduler.trace).toEqual(first.scheduler.trace);
    expect(second.store.snapshot()).toEqual(first.store.snapshot());

    reset();
    const replayed = await recoveryStateScenario(3004, { trace: first.scheduler.trace });
    expect(replayed.scheduler.trace).toEqual(first.scheduler.trace);
    expect(replayed.store.snapshot()).toEqual(first.store.snapshot());
  });

  it('fails loudly with ReplayDivergenceError when a recorded trace diverges', async () => {
    const recorded = await recoveryStateScenario(3009, { seed: 3009 });
    reset();
    const tampered = [...recorded.scheduler.trace];
    tampered[2] = 'unknown-actor#1:set';
    await expect(recoveryStateScenario(3009, { trace: tampered })).rejects.toBeInstanceOf(ReplayDivergenceError);
  });
});
