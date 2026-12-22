import { ForbiddenException, Injectable, Logger } from '@nestjs/common';

export interface CancellationActor {
  userId: string;
  roles?: string[];
}

export type CleanupHandler = () => Promise<void> | void;

export interface TrackedJobState {
  jobId: string;
  ownerId: string;
  status: 'running' | 'cancelling' | 'cancelled' | 'completed';
  cancelReason?: string;
  cleanupErrors: string[];
  updatedAt: string;
}

/**
 * Coordinates cooperative cancellation and LIFO resource cleanup for long-running jobs (#712).
 */
@Injectable()
export class JobCancellationService {
  private readonly logger = new Logger(JobCancellationService.name);
  private readonly jobs = new Map<
    string,
    {
      state: TrackedJobState;
      controller: AbortController;
      cleanups: CleanupHandler[];
    }
  >();

  registerJob(jobId: string, ownerId: string): AbortSignal {
    const controller = new AbortController();
    this.jobs.set(jobId, {
      state: {
        jobId,
        ownerId,
        status: 'running',
        cleanupErrors: [],
        updatedAt: new Date().toISOString(),
      },
      controller,
      cleanups: [],
    });
    return controller.signal;
  }

  onCleanup(jobId: string, handler: CleanupHandler): void {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      throw new Error(`Unknown job: ${jobId}`);
    }
    entry.cleanups.push(handler);
  }

  markCompleted(jobId: string): void {
    const entry = this.jobs.get(jobId);
    if (!entry || entry.state.status !== 'running') return;
    entry.state.status = 'completed';
    entry.state.updatedAt = new Date().toISOString();
    entry.cleanups.length = 0;
  }

  getState(jobId: string): TrackedJobState | undefined {
    const entry = this.jobs.get(jobId);
    return entry ? { ...entry.state, cleanupErrors: [...entry.state.cleanupErrors] } : undefined;
  }

  async cancelJob(
    jobId: string,
    actor: CancellationActor,
    reason = 'Cancelled by request',
  ): Promise<TrackedJobState> {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      throw new Error(`Unknown job: ${jobId}`);
    }

    const isAdmin = Boolean(actor.roles?.includes('admin'));
    if (entry.state.ownerId !== actor.userId && !isAdmin) {
      throw new ForbiddenException('Not authorized to cancel this job');
    }

    if (entry.state.status === 'cancelled') {
      return this.getState(jobId)!;
    }
    if (entry.state.status === 'completed') {
      return this.getState(jobId)!;
    }

    entry.state.status = 'cancelling';
    entry.state.cancelReason = reason;
    entry.controller.abort(new Error(reason));

    const errors: string[] = [];
    const remaining: CleanupHandler[] = [];
    // Run cleanup hooks in LIFO order so dependent resources unwind safely.
    for (let i = entry.cleanups.length - 1; i >= 0; i -= 1) {
      const hook = entry.cleanups[i];
      try {
        await hook();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(msg);
        remaining.unshift(hook);
        this.logger.warn(`Cleanup hook failed for job ${jobId}: ${msg}`);
      }
    }

    entry.cleanups = remaining;
    entry.state.cleanupErrors = errors;
    if (errors.length === 0) {
      entry.state.status = 'cancelled';
    }
    entry.state.updatedAt = new Date().toISOString();
    return this.getState(jobId)!;
  }
}
