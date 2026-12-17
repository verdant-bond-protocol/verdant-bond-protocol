import { ForbiddenException, Injectable } from '@nestjs/common';

export type CheckpointStatus = 'pending' | 'committed' | 'rolled_back' | 'failed';

export interface DurableCheckpoint<T = unknown> {
  key: string;
  actorId: string;
  status: CheckpointStatus;
  attempts: number;
  result?: T;
  lastError?: string;
  updatedAt: string;
}

export interface CheckpointActor {
  userId: string;
  roles?: string[];
}

/**
 * Durable checkpoint coordinator around external side effects (#713).
 * Guarantees idempotent replay for committed steps and rollback compensation on failure.
 */
@Injectable()
export class DurableCheckpointService {
  private readonly store = new Map<string, DurableCheckpoint<unknown>>();

  getCheckpoint<T = unknown>(key: string): DurableCheckpoint<T> | undefined {
    const entry = this.store.get(key);
    return entry ? ({ ...entry } as DurableCheckpoint<T>) : undefined;
  }

  async runWithCheckpoint<T>(
    key: string,
    actor: CheckpointActor,
    effect: () => Promise<T>,
    compensate?: (err: unknown) => Promise<void> | void,
  ): Promise<DurableCheckpoint<T>> {
    const existing = this.store.get(key);
    const isAdmin = Boolean(actor.roles?.includes('admin'));

    if (existing && existing.actorId !== actor.userId && !isAdmin) {
      throw new ForbiddenException('Not authorized to resume or modify this checkpoint');
    }

    if (existing?.status === 'committed') {
      return { ...existing } as DurableCheckpoint<T>;
    }

    const attempts = (existing?.attempts ?? 0) + 1;
    const pending: DurableCheckpoint<T> = {
      key,
      actorId: existing?.actorId ?? actor.userId,
      status: 'pending',
      attempts,
      updatedAt: new Date().toISOString(),
    };
    this.store.set(key, pending);

    try {
      const result = await effect();
      const committed: DurableCheckpoint<T> = {
        ...pending,
        status: 'committed',
        result,
        updatedAt: new Date().toISOString(),
      };
      this.store.set(key, committed);
      return { ...committed };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      let status: CheckpointStatus = 'failed';
      if (compensate) {
        try {
          await compensate(err);
          status = 'rolled_back';
        } catch {
          status = 'failed';
        }
      }
      const failed: DurableCheckpoint<T> = {
        ...pending,
        status,
        lastError: message,
        updatedAt: new Date().toISOString(),
      };
      this.store.set(key, failed);
      throw err;
    }
  }
}
