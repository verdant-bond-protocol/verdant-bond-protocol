import { Inject, Injectable, Optional } from '@nestjs/common';
import { DependencyHealth, DependencyTier, HealthIndicator } from '../health.interface';

export const SOROBAN_RPC_HEALTH_OPTIONS = 'SOROBAN_RPC_HEALTH_OPTIONS';

export interface SorobanGetHealthRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    status: string;
    latestLedger?: number;
    oldestLedger?: number;
    latestLedgerCloseTime?: string | number;
    oldestLedgerCloseTime?: string | number;
    ledgerRetentionWindow?: number;
  };
  error?: {
    code: number;
    message: string;
  };
}

export type RpcFetchFn = (
  url: string,
  init: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<SorobanGetHealthRpcResponse>;
}>;

export interface SorobanRpcHealthOptions {
  rpcUrl?: string;
  timeoutMs?: number;
  maxLedgerLagSec?: number;
  maxAttempts?: number;
  retryBackoffMs?: number;
  fetchFn?: RpcFetchFn;
  nowMs?: () => number;
}

const DEFAULT_SOROBAN_RPC_URL = 'https://soroban-testnet.stellar.org';
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_LEDGER_LAG_SEC = 60;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_BACKOFF_MS = 25;

/**
 * Stellar Soroban RPC dependency health indicator (#717).
 *
 * Queries the Soroban RPC JSON-RPC 2.0 `getHealth` method and evaluates:
 *  - Transport availability and bounded retry on transient 5xx/timeouts
 *  - Node reported `status === 'healthy'`
 *  - Ledger freshness via `latestLedgerCloseTime` (stale ledger -> `degraded`)
 *  - Retention window sanity (`latestLedger >= oldestLedger`)
 *
 * Time: O(maxAttempts), Space: O(1).
 */
@Injectable()
export class SorobanRpcHealthIndicator implements HealthIndicator {
  readonly name = 'soroban-rpc';
  readonly critical = true;
  readonly tier: DependencyTier = 'critical';
  readonly publicDescription = 'Stellar Soroban JSON-RPC node for smart contract reads and submissions.';

  private readonly rpcUrl: string;
  private readonly timeoutMs: number;
  private readonly maxLedgerLagSec: number;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: number;
  private readonly fetchFn: RpcFetchFn;
  private readonly nowMs: () => number;

  constructor(
    @Optional()
    @Inject(SOROBAN_RPC_HEALTH_OPTIONS)
    options: SorobanRpcHealthOptions = {},
  ) {
    this.rpcUrl = options.rpcUrl ?? process.env.SOROBAN_RPC_URL ?? DEFAULT_SOROBAN_RPC_URL;
    this.timeoutMs = options.timeoutMs ?? this.parseEnvInt('SOROBAN_RPC_HEALTH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
    this.maxLedgerLagSec =
      options.maxLedgerLagSec ?? this.parseEnvInt('SOROBAN_RPC_MAX_LEDGER_LAG_SEC', DEFAULT_MAX_LEDGER_LAG_SEC);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
    this.fetchFn =
      options.fetchFn ??
      (async (url, init) => {
        const res = await fetch(url, init);
        return {
          ok: res.ok,
          status: res.status,
          json: () => res.json() as Promise<SorobanGetHealthRpcResponse>,
        };
      });
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private parseEnvInt(key: string, fallback: number): number {
    const raw = process.env[key];
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  async check(): Promise<DependencyHealth> {
    const start = this.nowMs();
    let lastError = 'Soroban RPC health probe failed';
    let attempts = 0;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      attempts = attempt;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const res = await this.fetchFn(this.rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (!res.ok) {
          lastError = `Soroban RPC HTTP ${res.status}`;
          // Only retry 5xx and 429; 4xx is terminal
          if (res.status >= 400 && res.status < 500 && res.status !== 429) {
            break;
          }
        } else {
          const payload = await res.json();
          if (payload?.error) {
            return {
              name: this.name,
              state: 'down',
              message: `Soroban RPC error (${payload.error.code}): ${payload.error.message}`,
              latencyMs: Math.max(0, this.nowMs() - start),
              lastCheckedAt: new Date(this.nowMs()).toISOString(),
              critical: this.critical,
              tier: this.tier,
              attempts,
              publicDescription: this.publicDescription,
            };
          }

          const result = payload?.result;
          if (!result || result.status !== 'healthy') {
            return {
              name: this.name,
              state: 'down',
              message: `Soroban RPC reported status "${result?.status ?? 'unknown'}"`,
              latencyMs: Math.max(0, this.nowMs() - start),
              lastCheckedAt: new Date(this.nowMs()).toISOString(),
              critical: this.critical,
              tier: this.tier,
              attempts,
              publicDescription: this.publicDescription,
            };
          }

          // Verify retention window invariants when ledger metadata is present
          if (
            typeof result.latestLedger === 'number' &&
            typeof result.oldestLedger === 'number' &&
            result.latestLedger < result.oldestLedger
          ) {
            return {
              name: this.name,
              state: 'degraded',
              message: `Soroban RPC inconsistent ledger window (${result.oldestLedger}..${result.latestLedger})`,
              latencyMs: Math.max(0, this.nowMs() - start),
              lastCheckedAt: new Date(this.nowMs()).toISOString(),
              critical: this.critical,
              tier: this.tier,
              attempts,
              publicDescription: this.publicDescription,
            };
          }

          // Check ledger close freshness (latestLedgerCloseTime is Unix seconds string in Soroban RPC)
          if (result.latestLedgerCloseTime !== undefined) {
            const closeTimeSec = Number(result.latestLedgerCloseTime);
            const nowSec = Math.floor(this.nowMs() / 1000);
            if (Number.isFinite(closeTimeSec) && nowSec - closeTimeSec > this.maxLedgerLagSec) {
              return {
                name: this.name,
                state: 'degraded',
                message: `Soroban RPC ledger stale by ${nowSec - closeTimeSec}s (ledger ${result.latestLedger ?? 'n/a'})`,
                latencyMs: Math.max(0, this.nowMs() - start),
                lastCheckedAt: new Date(this.nowMs()).toISOString(),
                critical: this.critical,
                tier: this.tier,
                attempts,
                publicDescription: this.publicDescription,
              };
            }
          }

          return {
            name: this.name,
            state: 'operational',
            message: `Soroban RPC healthy (ledger ${result.latestLedger ?? 'n/a'})`,
            latencyMs: Math.max(0, this.nowMs() - start),
            lastCheckedAt: new Date(this.nowMs()).toISOString(),
            critical: this.critical,
            tier: this.tier,
            attempts,
            publicDescription: this.publicDescription,
          };
        }
      } catch (err) {
        clearTimeout(timer);
        lastError =
          err instanceof Error && err.name === 'AbortError'
            ? `Soroban RPC timed out after ${this.timeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err);
      }

      if (attempt < this.maxAttempts && this.retryBackoffMs > 0) {
        const delay = this.retryBackoffMs * Math.pow(2, attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    return {
      name: this.name,
      state: 'down',
      message: lastError,
      latencyMs: Math.max(0, this.nowMs() - start),
      lastCheckedAt: new Date(this.nowMs()).toISOString(),
      critical: this.critical,
      tier: this.tier,
      attempts,
      publicDescription: this.publicDescription,
    };
  }
}
