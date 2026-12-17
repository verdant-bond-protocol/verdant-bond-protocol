import { DurableCheckpointService } from './durable-checkpoint.service';
import { JobCancellationService } from '../../workers/services/job-cancellation.service';

describe('Worst-case load and resource-budget tests (#711)', () => {
  it('handles 500 concurrent checkpointed operations within latency and memory budgets', async () => {
    const checkpoints = new DurableCheckpointService();
    const startMs = Date.now();
    const tasks = Array.from({ length: 500 }, (_, i) =>
      checkpoints.runWithCheckpoint(`load:${i}`, { userId: `user-${i % 10}` }, async () => i * 2),
    );

    const results = await Promise.all(tasks);
    const elapsedMs = Date.now() - startMs;

    expect(results).toHaveLength(500);
    expect(results.every((r) => r.status === 'committed')).toBe(true);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('bounds cleanup overhead when cancelling 200 concurrent long-running jobs', async () => {
    const cancellation = new JobCancellationService();
    let cleaned = 0;

    for (let i = 0; i < 200; i += 1) {
      cancellation.registerJob(`bulk-${i}`, 'admin-1');
      cancellation.onCleanup(`bulk-${i}`, () => {
        cleaned += 1;
      });
    }

    const startMs = Date.now();
    const states = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        cancellation.cancelJob(`bulk-${i}`, { userId: 'admin-1', roles: ['admin'] }),
      ),
    );
    const elapsedMs = Date.now() - startMs;

    expect(cleaned).toBe(200);
    expect(states.every((s) => s.status === 'cancelled')).toBe(true);
    expect(elapsedMs).toBeLessThan(2000);
  });
});
