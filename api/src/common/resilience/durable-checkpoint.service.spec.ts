import { ForbiddenException } from '@nestjs/common';
import { DurableCheckpointService } from './durable-checkpoint.service';

describe('DurableCheckpointService (#713)', () => {
  it('commits side effect once and replays cached result on retry without re-executing', async () => {
    const svc = new DurableCheckpointService();
    const effect = jest.fn().mockResolvedValue({ txHash: 'tx-123' });

    const first = await svc.runWithCheckpoint('mint:bond-1', { userId: 'u1' }, effect);
    const second = await svc.runWithCheckpoint('mint:bond-1', { userId: 'u1' }, effect);

    expect(first.status).toBe('committed');
    expect(first.result).toEqual({ txHash: 'tx-123' });
    expect(second).toEqual(first);
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('runs compensation and records rolled_back on failure, then allows retry', async () => {
    const svc = new DurableCheckpointService();
    const compensate = jest.fn();
    let call = 0;
    const effect = jest.fn(async () => {
      call += 1;
      if (call === 1) throw new Error('RPC timeout');
      return { ok: true };
    });

    await expect(
      svc.runWithCheckpoint('disburse:1', { userId: 'u1' }, effect, compensate),
    ).rejects.toThrow('RPC timeout');

    expect(compensate).toHaveBeenCalledTimes(1);
    expect(svc.getCheckpoint('disburse:1')?.status).toBe('rolled_back');

    const retried = await svc.runWithCheckpoint('disburse:1', { userId: 'u1' }, effect, compensate);
    expect(retried.status).toBe('committed');
    expect(retried.attempts).toBe(2);
  });

  it('enforces actor authorization on checkpoint resume', async () => {
    const svc = new DurableCheckpointService();
    await svc.runWithCheckpoint('op:1', { userId: 'owner-1' }, async () => 'done');

    await expect(
      svc.runWithCheckpoint('op:1', { userId: 'other-user' }, async () => 'hijack'),
    ).rejects.toThrow(ForbiddenException);
  });
});
