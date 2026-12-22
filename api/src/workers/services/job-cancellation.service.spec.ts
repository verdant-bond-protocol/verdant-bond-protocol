import { ForbiddenException } from '@nestjs/common';
import { JobCancellationService } from './job-cancellation.service';

describe('JobCancellationService (#712)', () => {
  it('aborts signal and executes cleanup hooks in LIFO order on normal cancellation', async () => {
    const svc = new JobCancellationService();
    const order: string[] = [];
    const signal = svc.registerJob('job-1', 'user-1');

    svc.onCleanup('job-1', () => {
      order.push('first-registered');
    });
    svc.onCleanup('job-1', () => {
      order.push('second-registered');
    });

    const state = await svc.cancelJob('job-1', { userId: 'user-1' }, 'User aborted');

    expect(signal.aborted).toBe(true);
    expect(order).toEqual(['second-registered', 'first-registered']);
    expect(state.status).toBe('cancelled');
    expect(state.cleanupErrors).toEqual([]);
  });

  it('rejects unauthorized cancellation attempts without aborting the job', async () => {
    const svc = new JobCancellationService();
    const signal = svc.registerJob('job-2', 'owner-1');

    await expect(svc.cancelJob('job-2', { userId: 'intruder' })).rejects.toThrow(
      ForbiddenException,
    );
    expect(signal.aborted).toBe(false);

    // Admin override succeeds
    const state = await svc.cancelJob('job-2', { userId: 'admin-1', roles: ['admin'] });
    expect(state.status).toBe('cancelled');
  });

  it('retains failed cleanup hooks for retry and finishes cleanly once retry succeeds', async () => {
    const svc = new JobCancellationService();
    svc.registerJob('job-3', 'user-1');

    let attempts = 0;
    svc.onCleanup('job-3', () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('temporary lock release failure');
      }
    });

    const first = await svc.cancelJob('job-3', { userId: 'user-1' });
    expect(first.status).toBe('cancelling');
    expect(first.cleanupErrors).toEqual(['temporary lock release failure']);

    const retried = await svc.cancelJob('job-3', { userId: 'user-1' });
    expect(retried.status).toBe('cancelled');
    expect(retried.cleanupErrors).toEqual([]);
    expect(attempts).toBe(2);
  });

  it('is idempotent when cancelling an already completed job', async () => {
    const svc = new JobCancellationService();
    const hook = jest.fn();
    svc.registerJob('job-4', 'user-1');
    svc.onCleanup('job-4', hook);
    svc.markCompleted('job-4');

    const state = await svc.cancelJob('job-4', { userId: 'user-1' });
    expect(state.status).toBe('completed');
    expect(hook).not.toHaveBeenCalled();
  });
});
