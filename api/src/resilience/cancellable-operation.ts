export type OperationStatus = 'running' | 'completed' | 'cancelled' | 'failed';

export class OperationCancelledError extends Error {
  constructor(operationId: string, reason?: string) {
    super(reason ? `Operation ${operationId} cancelled: ${reason}` : `Operation ${operationId} cancelled`);
    this.name = 'OperationCancelledError';
  }
}

export interface OperationContext {
  readonly signal: AbortSignal;
  registerCleanup(fn: () => void | Promise<void>): void;
  throwIfCancelled(): void;
}

export interface OperationRecord {
  id: string;
  ownerId: string;
  status: OperationStatus;
  cleanupErrors: string[];
}

/**
 * Manages cooperative cancellation and LIFO resource cleanup for long-running
 * operations (#663), with owner/admin cancel authorization and idempotent cancel.
 */
export class CancellableOperationManager {
  private readonly controllers = new Map<string, AbortController>();
  private readonly records = new Map<string, OperationRecord>();
  private readonly cleanups = new Map<string, Array<() => void | Promise<void>>>();

  async run<T>(
    id: string,
    ownerId: string,
    fn: (ctx: OperationContext) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.controllers.has(id)) {
      throw new Error(`Operation ${id} is already running`);
    }
    const controller = new AbortController();
    const record: OperationRecord = { id, ownerId, status: 'running', cleanupErrors: [] };
    this.controllers.set(id, controller);
    this.records.set(id, record);
    this.cleanups.set(id, []);

    const timer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => controller.abort(new OperationCancelledError(id, 'timeout')), timeoutMs)
        : null;

    const ctx: OperationContext = {
      signal: controller.signal,
      registerCleanup: (cleanupFn) => {
        this.cleanups.get(id)?.push(cleanupFn);
      },
      throwIfCancelled: () => {
        if (controller.signal.aborted) {
          throw new OperationCancelledError(id);
        }
      },
    };

    try {
      const result = await fn(ctx);
      if (controller.signal.aborted) {
        record.status = 'cancelled';
        await this.runCleanups(id, record);
        throw new OperationCancelledError(id);
      }
      record.status = 'completed';
      return result;
    } catch (err) {
      if (controller.signal.aborted || err instanceof OperationCancelledError) {
        record.status = 'cancelled';
        await this.runCleanups(id, record);
        throw err instanceof OperationCancelledError ? err : new OperationCancelledError(id);
      }
      record.status = 'failed';
      await this.runCleanups(id, record);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      this.controllers.delete(id);
      this.cleanups.delete(id);
    }
  }

  cancel(id: string, actorId: string, actorRole: string, reason?: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    if (actorRole !== 'admin' && actorId !== record.ownerId) {
      throw new Error('Forbidden: only the operation owner or admin may cancel');
    }
    const controller = this.controllers.get(id);
    if (!controller || controller.signal.aborted) {
      return false;
    }
    controller.abort(new OperationCancelledError(id, reason));
    return true;
  }

  getRecord(id: string): OperationRecord | undefined {
    return this.records.get(id);
  }

  private async runCleanups(id: string, record: OperationRecord): Promise<void> {
    const hooks = this.cleanups.get(id) ?? [];
    for (let i = hooks.length - 1; i >= 0; i -= 1) {
      try {
        await hooks[i]();
      } catch (err) {
        record.cleanupErrors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
}
