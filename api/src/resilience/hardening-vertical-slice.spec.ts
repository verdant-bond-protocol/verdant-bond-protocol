import { evaluateRecordAccess } from './record-access-policy';
import {
  authorizeBudgetOverride,
  DEFAULT_RESOURCE_BUDGET,
  runWithinBudget,
} from './resource-budget';
import {
  CancellableOperationManager,
  OperationCancelledError,
} from './cancellable-operation';
import {
  CheckpointedExecutor,
  InMemoryCheckpointStore,
} from './durable-checkpoint';

describe('Hidden and archived record authorization (#661)', () => {
  const hidden = { id: 'rec-1', ownerId: 'u-owner', visibility: 'hidden' as const };
  const archived = { id: 'rec-2', ownerId: 'u-owner', visibility: 'archived' as const };

  it('returns opaque 404 to unauthorized callers on hidden records and allows owner/auditor/admin', () => {
    expect(evaluateRecordAccess({ actorId: 'u-other', role: 'investor' }, hidden, 'read')).toMatchObject({
      allowed: false,
      statusCode: 404,
    });
    expect(evaluateRecordAccess({ actorId: 'u-owner', role: 'owner' }, hidden, 'read').allowed).toBe(true);
    expect(evaluateRecordAccess({ actorId: 'u-aud', role: 'auditor' }, hidden, 'read').allowed).toBe(true);
    expect(evaluateRecordAccess({ actorId: 'u-adm', role: 'admin' }, hidden, 'restore').allowed).toBe(true);
  });

  it('keeps archived records immutable and restricts restore to admin (idempotent on retry)', () => {
    expect(evaluateRecordAccess({ actorId: 'u-owner', role: 'owner' }, archived, 'update').statusCode).toBe(409);
    expect(evaluateRecordAccess({ actorId: 'u-owner', role: 'owner' }, archived, 'restore').statusCode).toBe(403);
    expect(evaluateRecordAccess({ actorId: 'u-adm', role: 'admin' }, archived, 'restore').allowed).toBe(true);
    expect(
      evaluateRecordAccess(
        { actorId: 'u-adm', role: 'admin' },
        { ...archived, visibility: 'active' },
        'restore',
      ).statusCode,
    ).toBe(409);
  });
});

describe('Worst-case load tests and resource budgets (#662)', () => {
  it('processes a full 5,000-item worst-case batch within budget and rejects oversized batches', async () => {
    const items = Array.from({ length: 5_000 }, (_, i) => i);
    const result = await runWithinBudget(items, DEFAULT_RESOURCE_BUDGET, () => undefined);
    expect(result.withinBudget).toBe(true);
    expect(result.itemCount).toBe(5_000);

    await expect(
      runWithinBudget(Array.from({ length: 5_001 }, (_, i) => i), DEFAULT_RESOURCE_BUDGET, () => undefined),
    ).rejects.toThrow(/exceeds maxItemsPerBatch/);
  });

  it('enforces admin authorization on resource budget overrides', () => {
    expect(() => authorizeBudgetOverride('investor', { maxItemsPerBatch: 10_000 })).toThrow(/Forbidden/);
    expect(authorizeBudgetOverride('admin', { maxItemsPerBatch: 10_000 }).maxItemsPerBatch).toBe(10_000);
  });
});

describe('Cancellation and cleanup for long operations (#663)', () => {
  it('runs LIFO cleanups on cancel, enforces owner/admin auth, and makes repeated cancel idempotent', async () => {
    const mgr = new CancellableOperationManager();
    const order: string[] = [];

    const running = mgr.run('op-1', 'owner-1', async (ctx) => {
      ctx.registerCleanup(() => { order.push('first'); });
      ctx.registerCleanup(() => { order.push('second'); });
      await new Promise((resolve) => setTimeout(resolve, 40));
      ctx.throwIfCancelled();
      return 'done';
    });

    expect(() => mgr.cancel('op-1', 'stranger', 'investor')).toThrow(/Forbidden/);
    expect(mgr.cancel('op-1', 'owner-1', 'owner', 'user requested')).toBe(true);
    expect(mgr.cancel('op-1', 'owner-1', 'owner')).toBe(false);

    await expect(running).rejects.toBeInstanceOf(OperationCancelledError);
    expect(order).toEqual(['second', 'first']);
    expect(mgr.getRecord('op-1')?.status).toBe('cancelled');
  });
});

describe('Durable checkpoints around external side effects (#664)', () => {
  it('skips completed side-effect steps on retry and runs authorized reverse rollback', async () => {
    const store = new InMemoryCheckpointStore();
    const executor = new CheckpointedExecutor(store);

    let step1Calls = 0;
    let step2Calls = 0;
    const compensated: string[] = [];

    const steps = [
      {
        name: 'reserve_funds',
        execute: async () => {
          step1Calls += 1;
          return { reservationId: 'res-1' };
        },
        compensate: async () => {
          compensated.push('reserve_funds');
        },
      },
      {
        name: 'submit_tx',
        execute: async () => {
          step2Calls += 1;
          if (step2Calls === 1) throw new Error('rpc temporary failure');
          return { txHash: '0xabc' };
        },
        compensate: async () => {
          compensated.push('submit_tx');
        },
      },
    ];

    await expect(executor.run('wf-1', steps)).rejects.toThrow('rpc temporary failure');
    expect(step1Calls).toBe(1);
    expect(step2Calls).toBe(1);

    // Retry must NOT re-run step 1.
    const out = await executor.run('wf-1', steps);
    expect(step1Calls).toBe(1);
    expect(step2Calls).toBe(2);
    expect(out.submit_tx).toEqual({ txHash: '0xabc' });

    // Rollback requires operator/admin role and compensates in reverse order.
    await expect(executor.rollback('wf-1', 'investor', steps)).rejects.toThrow(/Forbidden/);
    const rolled = await executor.rollback('wf-1', 'admin', steps);
    expect(rolled).toEqual(['submit_tx', 'reserve_funds']);
    expect(compensated).toEqual(['submit_tx', 'reserve_funds']);
  });
});
