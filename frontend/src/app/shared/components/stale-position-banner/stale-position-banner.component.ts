import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  PositionFreshnessStatus,
  StaleReason,
} from '../../services/stale-position-refresh.service';

const STALE_REASON_LABELS: Record<StaleReason, string> = {
  ttl_expired: 'Position data is older than the freshness window.',
  pending_tx_finalized: 'A recent transaction finalized; balances may have changed.',
  mutation_completed: 'A bond or credit action completed; refresh to see updated positions.',
  tab_visibility_return: 'You returned to this tab; positions may be out of date.',
  wallet_mismatch: 'Connected wallet changed; refresh required.',
  manual_invalidation: 'Positions were marked stale and should be refreshed.',
};

/**
 * Accessible stale-position status and refresh banner (#778).
 * Surfaces stale, refreshing/retrying, error, and unauthorized position states
 * with explicit user-triggered refresh recovery.
 */
@Component({
  selector: 'app-stale-position-banner',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (status === 'stale') {
      <div class="position-banner banner-stale" role="status" aria-live="polite" data-testid="stale-position-banner">
        <span class="banner-text">
          <strong>Positions may be stale.</strong> {{ reasonLabel }}
        </span>
        @if (canRefresh) {
          <button
            type="button"
            class="banner-btn"
            data-testid="stale-position-refresh-btn"
            (click)="refreshRequested.emit()"
          >
            Refresh Positions
          </button>
        }
      </div>
    } @else if (status === 'refreshing') {
      <div class="position-banner banner-refreshing" role="status" aria-live="polite" data-testid="refreshing-position-banner">
        <span class="banner-text">
          @if (retryAttempt > 0) {
            Refreshing positions (retry {{ retryAttempt }})…
          } @else {
            Refreshing positions…
          }
        </span>
      </div>
    } @else if (status === 'error') {
      <div class="position-banner banner-error" role="alert" data-testid="error-position-banner">
        <span class="banner-text">{{ errorMessage || 'Failed to refresh positions.' }}</span>
        @if (canRefresh) {
          <button
            type="button"
            class="banner-btn"
            data-testid="error-position-retry-btn"
            (click)="refreshRequested.emit()"
          >
            Retry Refresh
          </button>
        }
      </div>
    } @else if (status === 'unauthorized') {
      <div class="position-banner banner-unauthorized" role="alert" data-testid="unauthorized-position-banner">
        <span class="banner-text">
          {{ errorMessage || 'Wallet authorization required to view or refresh positions.' }}
        </span>
      </div>
    }
  `,
  styles: [`
    .position-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 0.875rem;
      margin-bottom: 14px;
    }
    .banner-stale {
      background: #fffbeb;
      border: 1px solid #f59e0b;
      color: #92400e;
    }
    .banner-refreshing {
      background: #eff6ff;
      border: 1px solid #93c5fd;
      color: #1e40af;
    }
    .banner-error,
    .banner-unauthorized {
      background: #fef2f2;
      border: 1px solid #fca5a5;
      color: #991b1b;
    }
    .banner-btn {
      padding: 5px 12px;
      border-radius: 6px;
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
      font-size: 0.8125rem;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .banner-btn:hover {
      opacity: 0.85;
    }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StalePositionBannerComponent {
  @Input() status: PositionFreshnessStatus = 'idle';
  @Input() staleReason: StaleReason | null = null;
  @Input() retryAttempt = 0;
  @Input() errorMessage: string | null = null;
  @Input() canRefresh = true;

  @Output() refreshRequested = new EventEmitter<void>();

  get reasonLabel(): string {
    if (!this.staleReason) {
      return STALE_REASON_LABELS.ttl_expired;
    }
    return STALE_REASON_LABELS[this.staleReason] ?? STALE_REASON_LABELS.ttl_expired;
  }
}
