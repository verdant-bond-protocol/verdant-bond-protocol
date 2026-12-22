import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { TelemetryService } from '../common/services/telemetry.service';
import {
  DEFAULT_FALLBACK_CONFIGS,
  DependencyType,
  FallbackStrategy,
} from './dependency-fallback-config';
import { DependencyFallbackService } from './dependency-fallback.service';

export interface OutageExecutionResult<T> {
  data: T;
  degraded: boolean;
  stale: boolean;
  queuedForRetry: boolean;
  dependency: DependencyType;
  strategy: FallbackStrategy;
  cachedAt: string | null;
  message: string;
}

export interface DependencyOutageItem {
  dependency: DependencyType;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  strategy: FallbackStrategy;
  criticalPath: boolean;
  failureCount: number;
  nextRetryAt: string | null;
  userGuidance: string;
}

export interface DependencyOutageSummary {
  overallStatus: 'operational' | 'degraded' | 'outage';
  degradedCount: number;
  criticalOutage: boolean;
  dependencies: DependencyOutageItem[];
  generatedAt: string;
}

export interface RecoveryProbeResult {
  dependency: DependencyType;
  recovered: boolean;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  alreadyHealthy: boolean;
  message: string;
  checkedAt: string;
}

export interface OutageRecoveryActor {
  id: string;
  roles?: string[];
  permissions?: string[];
}

/**
 * Dependency outage fallback metadata and controlled recovery orchestration (#654).
 *
 * Bridges backend circuit-breaker state with user-safe outage summaries,
 * cached/stale fallback execution metadata, and single-flight recovery probing.
 */
@Injectable()
export class DependencyOutageRecoveryService {
  private readonly logger = new Logger(DependencyOutageRecoveryService.name);
  private readonly activeProbes = new Map<DependencyType, Promise<RecoveryProbeResult>>();

  constructor(
    private readonly fallbackService: DependencyFallbackService,
    private readonly telemetry: TelemetryService,
  ) {}

  async executeWithOutageMetadata<T>(
    dependency: DependencyType,
    operation: () => Promise<T>,
    options: {
      cacheKey?: string;
      cacheTtlSeconds?: number;
      maxStalenessSeconds?: number;
      fallbackFn?: () => Promise<T> | T;
    } = {},
  ): Promise<OutageExecutionResult<T>> {
    const config = DEFAULT_FALLBACK_CONFIGS[dependency];
    const cacheKey = options.cacheKey;

    try {
      const data = await this.fallbackService.executeWithFallback(dependency, async () => {
        const fresh = await operation();
        if (cacheKey) {
          this.fallbackService.cacheResponse(
            cacheKey,
            { value: fresh, cachedAt: new Date().toISOString() },
            options.cacheTtlSeconds ?? config.ttl ?? 300,
          );
        }
        return fresh;
      });

      const maybeDegraded = data as Record<string, unknown> | null;
      if (maybeDegraded && typeof maybeDegraded === 'object' && maybeDegraded._degraded === true) {
        return {
          data,
          degraded: true,
          stale: false,
          queuedForRetry: false,
          dependency,
          strategy: config.strategy,
          cachedAt: null,
          message: String(maybeDegraded.message ?? `${dependency} operating in degraded mode`),
        };
      }

      return {
        data,
        degraded: false,
        stale: false,
        queuedForRetry: false,
        dependency,
        strategy: config.strategy,
        cachedAt: null,
        message: `${dependency} operational`,
      };
    } catch (error) {
      if (cacheKey) {
        const cached = this.fallbackService.getCachedResponse(
          cacheKey,
          options.maxStalenessSeconds ?? config.maxStalenessSeconds,
        ) as { value: T; cachedAt: string } | null;

        if (cached) {
          this.telemetry.recordMetric('dependency.outage.cache_fallback', 1, { dependency });
          return {
            data: cached.value,
            degraded: true,
            stale: true,
            queuedForRetry: false,
            dependency,
            strategy: config.strategy,
            cachedAt: cached.cachedAt,
            message: `${dependency} unavailable; serving cached data from ${cached.cachedAt}`,
          };
        }
      }

      if (options.fallbackFn) {
        const fallbackData = await options.fallbackFn();
        return {
          data: fallbackData,
          degraded: true,
          stale: config.strategy === 'stale_data',
          queuedForRetry: config.strategy === 'queue_for_retry',
          dependency,
          strategy: config.strategy,
          cachedAt: null,
          message: `${dependency} unavailable; using fallback response (${config.strategy})`,
        };
      }

      throw error;
    }
  }

  getOutageSummary(): DependencyOutageSummary {
    const states = this.fallbackService.getCircuitBreakerStatus();
    const dependencies: DependencyOutageItem[] = states.map((breaker) => {
      const config = DEFAULT_FALLBACK_CONFIGS[breaker.dependency];
      return {
        dependency: breaker.dependency,
        state: breaker.state,
        strategy: config.strategy,
        criticalPath: Boolean(config.criticalPath),
        failureCount: breaker.failureCount,
        nextRetryAt: breaker.nextRetryAt ? breaker.nextRetryAt.toISOString() : null,
        userGuidance: this.guidanceFor(breaker.dependency, breaker.state, config.strategy),
      };
    });

    const degraded = dependencies.filter((d) => d.state !== 'CLOSED');
    const criticalOutage = degraded.some((d) => d.criticalPath && d.state === 'OPEN');
    const overallStatus: DependencyOutageSummary['overallStatus'] =
      criticalOutage ? 'outage' : degraded.length > 0 ? 'degraded' : 'operational';

    return {
      overallStatus,
      degradedCount: degraded.length,
      criticalOutage,
      dependencies,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Admin/operator recovery probe. Single-flight per dependency and idempotent when healthy.
   */
  async probeAndRecover(
    dependency: DependencyType,
    probeFn: () => Promise<boolean>,
    actor: OutageRecoveryActor,
  ): Promise<RecoveryProbeResult> {
    this.assertAuthorized(actor);

    const existingProbe = this.activeProbes.get(dependency);
    if (existingProbe) {
      return existingProbe;
    }

    const promise = this.runProbe(dependency, probeFn).finally(() => {
      this.activeProbes.delete(dependency);
    });
    this.activeProbes.set(dependency, promise);
    return promise;
  }

  private async runProbe(
    dependency: DependencyType,
    probeFn: () => Promise<boolean>,
  ): Promise<RecoveryProbeResult> {
    const breaker = this.fallbackService
      .getCircuitBreakerStatus()
      .find((b) => b.dependency === dependency);

    if (breaker && breaker.state === 'CLOSED' && breaker.failureCount === 0) {
      return {
        dependency,
        recovered: true,
        state: 'CLOSED',
        alreadyHealthy: true,
        message: `${dependency} is already healthy`,
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const start = Date.now();
      const healthy = await probeFn();
      if (healthy) {
        this.fallbackService.resetCircuitBreaker(dependency);
        this.fallbackService.recordHealthCheck(dependency, true, Date.now() - start);
        this.telemetry.recordMetric('dependency.outage.recovered', 1, { dependency });
        return {
          dependency,
          recovered: true,
          state: 'CLOSED',
          alreadyHealthy: false,
          message: `${dependency} recovered and circuit closed`,
          checkedAt: new Date().toISOString(),
        };
      }
      this.fallbackService.recordHealthCheck(dependency, false, undefined, 'Recovery probe returned false');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Recovery probe for ${dependency} failed: ${msg}`);
      this.fallbackService.recordHealthCheck(dependency, false, undefined, msg);
    }

    const updated = this.fallbackService
      .getCircuitBreakerStatus()
      .find((b) => b.dependency === dependency);

    return {
      dependency,
      recovered: false,
      state: updated?.state ?? 'OPEN',
      alreadyHealthy: false,
      message: `${dependency} remains unavailable; fallback stays active`,
      checkedAt: new Date().toISOString(),
    };
  }

  private guidanceFor(
    dependency: DependencyType,
    state: 'CLOSED' | 'OPEN' | 'HALF_OPEN',
    strategy: FallbackStrategy,
  ): string {
    if (state === 'CLOSED') {
      return `${dependency} is operating normally.`;
    }
    switch (strategy) {
      case 'read_cache':
      case 'stale_data':
        return `${dependency} is unavailable. Showing cached data while waiting for recovery.`;
      case 'queue_for_retry':
        return `${dependency} is unavailable. New submissions can be queued and retried safely.`;
      case 'degrade_gracefully':
        return `${dependency} is degraded. Core workflows remain available with reduced caching.`;
      case 'circuit_break':
      default:
        return `${dependency} is temporarily unavailable. Retry after the backoff window.`;
    }
  }

  private assertAuthorized(actor: OutageRecoveryActor): void {
    const roles = actor?.roles ?? [];
    const perms = actor?.permissions ?? [];
    const allowed =
      Boolean(actor?.id) &&
      (roles.some((r) => r.toUpperCase() === 'ADMIN') || perms.includes('ops:recover'));
    if (!allowed) {
      throw new ForbiddenException('Operator recovery requires ADMIN role or ops:recover permission');
    }
  }
}
