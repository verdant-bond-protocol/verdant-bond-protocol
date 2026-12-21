import { CommonModule } from '@angular/common';
import { Component, computed, input, output, signal } from '@angular/core';
import { AppError, normalizeApiError } from '../../errors/api-error';

export type OutageBannerPhase = 'healthy' | 'degraded' | 'outage' | 'recovering' | 'recovered';
export type OutageFallbackMode = 'stale_cache' | 'queued_offline' | 'read_only' | 'unavailable';

let nextOutageId = 0;

/**
 * Accessible dependency outage fallback and recovery banner (#654).
 *
 * Surfaces degraded fallback context (stale cache timestamp, queued mutations)
 * and provides a single-flight guarded recovery probe + optional queue drain.
 */
@Component({
  selector: 'app-dependency-outage-recovery',
  standalone: true,
  imports: [CommonModule],
  template: `
    <section
      class="outage-recovery"
      [attr.data-phase]="effectivePhase()"
      [attr.aria-busy]="busy()"
      aria-label="Dependency status and recovery"
    >
      <p class="live-region" role="status" aria-live="polite" aria-atomic="true">{{ liveMessage() }}</p>

      <div
        *ngIf="effectivePhase() === 'degraded' || effectivePhase() === 'outage' || effectivePhase() === 'recovering'"
        class="outage-banner"
        role="alert"
        aria-live="assertive"
      >
        <p class="outage-title">
          <strong>{{ dependencyName() }}</strong> is currently
          {{ effectivePhase() === 'degraded' ? 'operating in fallback mode' : 'unavailable' }}.
        </p>
        <p class="outage-detail" [id]="detailId">{{ fallbackSummary() }}</p>
        <p *ngIf="lastError()" class="outage-error">{{ lastError()!.detail || 'Recovery probe failed' }}</p>

        <div class="outage-actions">
          <button
            type="button"
            class="recover-button"
            [disabled]="busy()"
            [attr.aria-describedby]="detailId"
            (click)="checkRecovery()"
          >{{ requiresAuthorization() ? 'Retry after signing in' : busy() ? 'Checking recovery…' : 'Check recovery' }}</button>
          <a *ngIf="requiresAuthorization()" class="auth-link" href="/auth">Sign in to continue</a>
        </div>
      </div>

      <div
        *ngIf="effectivePhase() === 'recovered'"
        class="recovered-banner"
        role="status"
        aria-live="polite"
      >
        <span>{{ dependencyName() }} connection restored.</span>
        <button
          *ngIf="queuedCount() > 0 && drainQueue()"
          type="button"
          class="drain-button"
          [disabled]="draining()"
          (click)="syncQueued()"
        >{{ draining() ? 'Syncing queued actions…' : 'Sync ' + queuedCount() + ' queued action(s)' }}</button>
      </div>
    </section>
  `,
  styles: [`
    .outage-recovery { font: inherit; }
    .live-region { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .outage-banner { border: 1px solid #b45309; background: #fffbeb; color: #78350f; padding: 12px; }
    .recovered-banner { border: 1px solid #166534; background: #f0fdf4; color: #166534; padding: 10px 12px; display: flex; gap: 12px; align-items: center; }
    .outage-actions { display: flex; gap: 12px; align-items: center; margin-top: 8px; }
  `],
})
export class DependencyOutageRecoveryComponent {
  readonly dependencyName = input.required<string>();
  readonly initialPhase = input<OutageBannerPhase>('degraded');
  readonly fallbackMode = input<OutageFallbackMode>('stale_cache');
  readonly staleTimestamp = input<string | null>(null);
  readonly queuedCount = input<number>(0);
  readonly recoverProbe = input.required<() => Promise<boolean>>();
  readonly drainQueue = input<(() => Promise<void>) | null>(null);

  readonly phaseOverride = signal<OutageBannerPhase | null>(null);
  readonly liveMessage = signal('');
  readonly lastError = signal<AppError | null>(null);
  readonly requiresAuthorization = signal(false);
  readonly draining = signal(false);

  readonly recovered = output<void>();
  readonly probeFailed = output<AppError>();
  readonly queueSynced = output<void>();

  readonly detailId = `outage-detail-${++nextOutageId}`;

  readonly effectivePhase = computed<OutageBannerPhase>(
    () => this.phaseOverride() ?? this.initialPhase(),
  );

  busy(): boolean {
    return this.effectivePhase() === 'recovering' || this.draining();
  }

  fallbackSummary(): string {
    switch (this.fallbackMode()) {
      case 'stale_cache':
        return this.staleTimestamp()
          ? `Showing cached data from ${this.staleTimestamp()} while live sync is paused.`
          : 'Showing cached data while live sync is paused.';
      case 'queued_offline':
        return `${this.queuedCount()} queued action(s) will replay safely once connectivity returns.`;
      case 'read_only':
        return 'Read-only fallback active; mutations are temporarily paused.';
      case 'unavailable':
      default:
        return 'Service temporarily unavailable. Retry shortly.';
    }
  }

  async checkRecovery(): Promise<void> {
    if (this.busy()) return;
    this.phaseOverride.set('recovering');
    this.liveMessage.set(`Checking ${this.dependencyName()} recovery…`);

    try {
      const healthy = await this.recoverProbe()();
      if (healthy) {
        this.lastError.set(null);
        this.requiresAuthorization.set(false);
        this.phaseOverride.set('recovered');
        this.liveMessage.set(`${this.dependencyName()} recovered.`);
        this.recovered.emit();
      } else {
        this.phaseOverride.set('outage');
        this.liveMessage.set(`${this.dependencyName()} is still unavailable.`);
      }
    } catch (error) {
      const normalized = normalizeApiError(error);
      const authError = normalized.status === 401 || normalized.status === 403;
      this.lastError.set(normalized);
      this.requiresAuthorization.set(authError);
      this.phaseOverride.set('outage');
      this.liveMessage.set(
        authError
          ? `Authorization required to recover ${this.dependencyName()}.`
          : `${this.dependencyName()} recovery check failed.`,
      );
      this.probeFailed.emit(normalized);
    }
  }

  async syncQueued(): Promise<void> {
    const drain = this.drainQueue();
    if (!drain || this.draining()) return;
    this.draining.set(true);
    this.liveMessage.set('Syncing queued actions…');
    try {
      await drain();
      this.liveMessage.set('Queued actions synced.');
      this.queueSynced.emit();
    } finally {
      this.draining.set(false);
    }
  }
}
