export type StepState = 'pending' | 'in_progress' | 'completed' | 'failed' | 'rolled_back';

export interface StepCheckpoint<T = unknown> {
  workflowId: string;
  stepName: string;
  state: StepState;
  output?: T;
  error?: string;
  attempts: number;
  updatedAt: string;
}

export interface CheckpointStore {
  get(workflowId: string, stepName: string): Promise<StepCheckpoint | null>;
  put(checkpoint: StepCheckpoint): Promise<void>;
  list(workflowId: string): Promise<StepCheckpoint[]>;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly data = new Map<string, StepCheckpoint>();

  private key(workflowId: string, stepName: string): string {
    return `${workflowId}::${stepName}`;
  }

  async get(workflowId: string, stepName: string): Promise<StepCheckpoint | null> {
    return this.data.get(this.key(workflowId, stepName)) ?? null;
  }

  async put(checkpoint: StepCheckpoint): Promise<void> {
    this.data.set(this.key(checkpoint.workflowId, checkpoint.stepName), { ...checkpoint });
  }

  async list(workflowId: string): Promise<StepCheckpoint[]> {
    return [...this.data.values()].filter((c) => c.workflowId === workflowId);
  }
}

export interface CheckpointedStep<T = unknown> {
  name: string;
  execute: () => Promise<T>;
  compensate?: (output: T) => Promise<void>;
}

/**
 * Executes multi-step external side effects with durable per-step checkpoints
 * (#664). Retries skip already-completed steps; explicit rollback runs
 * compensating actions in reverse order and requires operator/admin auth.
 */
export class CheckpointedExecutor {
  constructor(private readonly store: CheckpointStore) {}

  async run(
    workflowId: string,
    steps: readonly CheckpointedStep[],
  ): Promise<Record<string, unknown>> {
    const outputs: Record<string, unknown> = {};
    for (const step of steps) {
      const existing = await this.store.get(workflowId, step.name);
      if (existing?.state === 'completed') {
        outputs[step.name] = existing.output;
        continue;
      }

      const attempts = (existing?.attempts ?? 0) + 1;
      await this.store.put({
        workflowId,
        stepName: step.name,
        state: 'in_progress',
        attempts,
        updatedAt: new Date().toISOString(),
      });

      try {
        const output = await step.execute();
        await this.store.put({
          workflowId,
          stepName: step.name,
          state: 'completed',
          output,
          attempts,
          updatedAt: new Date().toISOString(),
        });
        outputs[step.name] = output;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.store.put({
          workflowId,
          stepName: step.name,
          state: 'failed',
          error: message,
          attempts,
          updatedAt: new Date().toISOString(),
        });
        throw err;
      }
    }
    return outputs;
  }

  async rollback(
    workflowId: string,
    actorRole: string,
    steps: readonly CheckpointedStep[],
  ): Promise<string[]> {
    if (actorRole !== 'admin' && actorRole !== 'operator') {
      throw new Error('Forbidden: only operator or admin may trigger checkpoint rollback');
    }
    const rolledBack: string[] = [];
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      const existing = await this.store.get(workflowId, step.name);
      if (existing?.state !== 'completed') continue;
      if (step.compensate) {
        await step.compensate(existing.output);
      }
      await this.store.put({
        ...existing,
        state: 'rolled_back',
        updatedAt: new Date().toISOString(),
      });
      rolledBack.push(step.name);
    }
    return rolledBack;
  }
}
