import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { EMPTY, Subscription, catchError, defer, retry, tap, throwError, timer } from 'rxjs';
import { ApiService, ApiProblemError } from './api.service';
import { WalletService } from '../../auth/wallet.service';
import { AuthService } from '../../auth/auth.service';
import { PortfolioResponse } from '../interfaces/bond.interface';
import { appErrorMessage } from '../errors/api-error';

export type PositionFreshnessStatus =
  | 'idle'
  | 'fresh'
  | 'stale'
  | 'refreshing'
  | 'error'
  | 'unauthorized';

export type StaleReason =
  | 'ttl_expired'
  | 'pending_tx_finalized'
  | 'mutation_completed'
  | 'tab_visibility_return'
  | 'wallet_mismatch'
  | 'manual_invalidation';

export interface PositionSnapshot {
  walletAddress: string;
  portfolio: PortfolioResponse;
  /** Client epoch timestamp (ms) when the snapshot was committed. */
  fetchedAtMs: number;
  /** Optional server-reported timestamp (ISO string) for monotonic ordering. */
  serverLoadedAt: string | null;
  /** Monotonically increasing client revision counter per wallet session. */
  revision: number;
}

export interface StalePositionConfig {
  /** Age in ms after which a committed snapshot is marked stale. */
  staleThresholdMs: number;
  /** Maximum automatic retry attempts for transient network/5xx errors. */
  maxRetries: number;
  /** Base exponential backoff delay in ms. */
  retryBaseDelayMs: number;
  /** Maximum backoff delay cap in ms. */
  retryMaxDelayMs: number;
  /** Whether a non-empty auth token is required in addition to a connected wallet. */
  requireAuthToken: boolean;
}

export const DEFAULT_STALE_POSITION_CONFIG: Readonly<StalePositionConfig> = Object.freeze({
  staleThresholdMs: 60_000,
  maxRetries: 3,
  retryBaseDelayMs: 500,
  retryMaxDelayMs: 4_000,
  requireAuthToken: false,
});

export interface RefreshPositionOptions {
  /** Force cache-busted refresh from backend (`force=true`). Defaults to true on refresh. */
  force?: boolean;
  /** Optional wallet address override; must match the currently connected wallet. */
  walletAddress?: string;
  /** Optional reason recorded if refresh is triggered due to staleness. */
  reason?: StaleReason;
}

/**
 * Frontend stale-position detection and refresh coordinator (#778).
 *
 * Guarantees:
 * 1. Wallet-scoped isolation: switching or disconnecting a wallet immediately
 *    cancels in-flight requests and clears prior account positions.
 * 2. Monotonic snapshot ordering: out-of-order responses with older `serverLoadedAt`
 *    timestamps never overwrite a newer confirmed position.
 * 3. Financial balance validation: malformed or negative position amounts are
 *    rejected before committing to UI state, preserving last-known-good state.
 * 4. Bounded retry with exponential backoff on transient failures, and immediate
 *    fail-closed clearing on 401/403 authorization failures.
 */
@Injectable({ providedIn: 'root' })
export class StalePositionRefreshService implements OnDestroy {
  private readonly apiService = inject(ApiService);
  private readonly walletService = inject(WalletService);
  private readonly authService = inject(AuthService);

  private config: StalePositionConfig = { ...DEFAULT_STALE_POSITION_CONFIG };
  private nowFn: () => number = () => Date.now();

  readonly snapshot = signal<PositionSnapshot | null>(null);
  readonly status = signal<PositionFreshnessStatus>('idle');
  readonly staleReason = signal<StaleReason | null>(null);
  readonly retryAttempt = signal(0);
  readonly errorMessage = signal<string | null>(null);

  readonly isStale = computed(() => this.status() === 'stale');
  readonly isRefreshing = computed(() => this.status() === 'refreshing');
  readonly isUnauthorized = computed(() => this.status() === 'unauthorized');
  readonly lastRefreshedAt = computed(() => this.snapshot()?.fetchedAtMs ?? null);
  readonly canRefresh = computed(
    () => Boolean(this.walletService.address()) && this.status() !== 'refreshing',
  );

  private activeSub: Subscription | null = null;
  private activeWallet: string | null = null;
  private revisionCounter = 0;

  /** Override runtime configuration (primarily for feature tuning and deterministic tests). */
  configure(partial: Partial<StalePositionConfig>, clock?: () => number): void {
    this.config = { ...this.config, ...partial };
    if (clock) {
      this.nowFn = clock;
    }
  }

  getConfig(): StalePositionConfig {
    return { ...this.config };
  }

  /**
   * Evaluates whether the currently cached position snapshot is stale or
   * unauthorized relative to the current clock and connected wallet.
   */
  evaluateStaleness(nowMs = this.nowFn()): PositionFreshnessStatus {
    const connected = this.walletService.address();
    if (!connected) {
      this.handleUnauthorized('Connect your wallet to view and refresh positions.');
      return this.status();
    }

    if (this.config.requireAuthToken && !this.authService.token()) {
      this.handleUnauthorized('Session expired. Please sign in again to refresh positions.');
      return this.status();
    }

    const current = this.snapshot();
    if (!current) {
      return this.status();
    }

    if (current.walletAddress !== connected) {
      this.onWalletChanged(connected);
      this.staleReason.set('wallet_mismatch');
      return this.status();
    }

    if (this.status() === 'refreshing') {
      return 'refreshing';
    }

    const ageMs = Math.max(0, nowMs - current.fetchedAtMs);
    if (ageMs >= this.config.staleThresholdMs) {
      this.status.set('stale');
      this.staleReason.set('ttl_expired');
    }

    return this.status();
  }

  /**
   * Explicitly marks the current position snapshot as stale (e.g. after a
   * bond subscription, transfer, credit claim, or tab visibility return).
   * Optionally triggers an immediate refresh.
   */
  markStale(reason: StaleReason, autoRefresh = false): void {
    if (this.status() === 'unauthorized') {
      return;
    }
    this.staleReason.set(reason);
    if (this.snapshot()) {
      this.status.set('stale');
    }
    if (autoRefresh && this.walletService.address()) {
      this.refresh({ force: true, reason });
    }
  }

  /**
   * Loads or refreshes the connected wallet's positions with authorization checks,
   * transient-error retries, and financial invariant validation.
   */
  refresh(options: RefreshPositionOptions = {}): void {
    const connected = this.walletService.address();
    if (!connected) {
      this.handleUnauthorized('Connect your wallet to view and refresh positions.');
      return;
    }

    if (options.walletAddress && options.walletAddress !== connected) {
      this.handleUnauthorized(
        'Authorization denied: requested wallet does not match connected wallet.',
      );
      return;
    }

    if (this.config.requireAuthToken && !this.authService.token()) {
      this.handleUnauthorized('Session expired. Please sign in again to refresh positions.');
      return;
    }

    if (this.activeWallet && this.activeWallet !== connected) {
      this.onWalletChanged(connected);
    }
    this.activeWallet = connected;

    // Cancel any in-flight refresh or pending retry timer before starting a new request.
    this.cancelInFlight();

    const force = options.force ?? true;
    const requestedWallet = connected;

    this.status.set('refreshing');
    this.errorMessage.set(null);
    this.retryAttempt.set(0);

    let lastError: unknown = null;

    this.activeSub = defer(() => this.apiService.getPortfolio(requestedWallet, force))
      .pipe(
        retry({
          count: this.config.maxRetries,
          delay: (error, attempt) => {
            lastError = error;
            if (this.isAuthError(error) || !this.isTransientError(error)) {
              return throwError(() => error);
            }
            this.retryAttempt.set(attempt);
            return timer(this.computeRetryDelayMs(attempt));
          },
        }),
        tap((raw) => {
          this.commitSnapshot(
            requestedWallet,
            raw as unknown as PortfolioResponse & { loadedAt?: string; walletAddress?: string },
          );
        }),
        catchError((error) => {
          const effectiveError = error ?? lastError;
          if (this.isAuthError(effectiveError)) {
            this.handleUnauthorized(
              appErrorMessage(
                effectiveError,
                'Your session is no longer authorized. Reconnect your wallet to refresh positions.',
              ),
            );
          } else {
            this.status.set('error');
            this.errorMessage.set(
              appErrorMessage(
                effectiveError,
                'Failed to refresh positions. Displayed balances may be stale.',
              ),
            );
          }
          return EMPTY;
        }),
      )
      .subscribe();
  }

  /**
   * Handles wallet account switches or disconnects: cancels in-flight requests
   * and immediately clears cached positions so data never leaks across wallets.
   */
  onWalletChanged(newAddress: string | null): void {
    this.cancelInFlight();
    this.activeWallet = newAddress;
    this.snapshot.set(null);
    this.retryAttempt.set(0);
    this.errorMessage.set(null);
    this.staleReason.set(null);
    this.status.set(newAddress ? 'idle' : 'unauthorized');
  }

  /**
   * Safe rollback / reset of all cached position state and timers.
   */
  reset(): void {
    this.cancelInFlight();
    this.activeWallet = null;
    this.revisionCounter = 0;
    this.snapshot.set(null);
    this.status.set('idle');
    this.staleReason.set(null);
    this.retryAttempt.set(0);
    this.errorMessage.set(null);
  }

  ngOnDestroy(): void {
    this.cancelInFlight();
  }

  private commitSnapshot(
    requestedWallet: string,
    payload: PortfolioResponse & { loadedAt?: string; walletAddress?: string },
  ): void {
    // Guard 1: Wallet must still match the connected wallet when response arrives.
    const currentWallet = this.walletService.address();
    if (!currentWallet || currentWallet !== requestedWallet) {
      this.onWalletChanged(currentWallet);
      return;
    }

    if (payload.walletAddress && payload.walletAddress !== requestedWallet) {
      this.handleUnauthorized(
        'Received position payload for a different wallet; cleared to prevent cross-account leakage.',
      );
      return;
    }

    // Guard 2: Validate financial invariants (no negative or non-numeric balances/amounts).
    const validationError = this.validatePortfolioInvariants(payload);
    if (validationError) {
      this.status.set('error');
      this.errorMessage.set(validationError);
      return;
    }

    // Guard 3: Monotonic server timestamp ordering (ignore older out-of-order responses).
    const incomingServerTs = typeof payload.loadedAt === 'string' ? payload.loadedAt : null;
    const existing = this.snapshot();
    if (
      existing &&
      existing.walletAddress === requestedWallet &&
      existing.serverLoadedAt &&
      incomingServerTs &&
      Date.parse(incomingServerTs) < Date.parse(existing.serverLoadedAt)
    ) {
      // Keep the newer committed snapshot and mark fresh rather than regressing state.
      this.status.set('fresh');
      this.staleReason.set(null);
      this.retryAttempt.set(0);
      this.errorMessage.set(null);
      return;
    }

    this.revisionCounter += 1;
    this.snapshot.set({
      walletAddress: requestedWallet,
      portfolio: payload,
      fetchedAtMs: this.nowFn(),
      serverLoadedAt: incomingServerTs,
      revision: this.revisionCounter,
    });
    this.status.set('fresh');
    this.staleReason.set(null);
    this.retryAttempt.set(0);
    this.errorMessage.set(null);
  }

  private validatePortfolioInvariants(portfolio: PortfolioResponse): string | null {
    if (!portfolio || typeof portfolio !== 'object') {
      return 'Invalid position payload received from server.';
    }

    const bondsHeld = Array.isArray(portfolio.bondsHeld) ? portfolio.bondsHeld : [];
    for (const bond of bondsHeld) {
      if (bond.balance !== undefined && !this.isValidNonNegativeAmount(bond.balance)) {
        return `Invalid bond position balance detected for bond ${bond.id}; preserving previous state.`;
      }
    }

    const claimable = Array.isArray(portfolio.claimableCredits) ? portfolio.claimableCredits : [];
    for (const credit of claimable) {
      if (credit.amount !== undefined && !this.isValidNonNegativeAmount(credit.amount)) {
        return 'Invalid claimable credit amount detected; preserving previous state.';
      }
    }

    return null;
  }

  private isValidNonNegativeAmount(value: unknown): boolean {
    if (typeof value === 'number') {
      return Number.isFinite(value) && value >= 0;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return false;
      // Accept non-negative integer or decimal strings
      return /^\d+(\.\d+)?$/.test(trimmed);
    }
    return false;
  }

  private handleUnauthorized(message: string): void {
    this.cancelInFlight();
    this.snapshot.set(null);
    this.status.set('unauthorized');
    this.errorMessage.set(message);
    this.retryAttempt.set(0);
  }

  private cancelInFlight(): void {
    if (this.activeSub) {
      this.activeSub.unsubscribe();
      this.activeSub = null;
    }
  }

  private computeRetryDelayMs(attempt: number): number {
    return Math.min(
      this.config.retryBaseDelayMs * Math.pow(2, attempt - 1),
      this.config.retryMaxDelayMs,
    );
  }

  private isAuthError(error: unknown): boolean {
    if (error instanceof HttpErrorResponse) {
      return error.status === 401 || error.status === 403;
    }
    if (error instanceof ApiProblemError) {
      return error.problem.status === 401 || error.problem.status === 403;
    }
    return false;
  }

  private isTransientError(error: unknown): boolean {
    if (error instanceof HttpErrorResponse) {
      return error.status === 0 || error.status === 429 || error.status >= 500;
    }
    if (error instanceof ApiProblemError) {
      return error.problem.status === 429 || error.problem.status >= 500;
    }
    return true;
  }
}
