import { Injectable, Logger } from '@nestjs/common';
import { TelemetryService } from '../common/services/telemetry.service';
import {
  DependencyType,
  DependencyFallbackConfig,
  DependencyHealthCheck,
  CircuitBreakerState,
  DEFAULT_FALLBACK_CONFIGS,
} from './dependency-fallback-config';

@Injectable()
export class DependencyFallbackService {
  private readonly logger = new Logger(DependencyFallbackService.name);
  private readonly circuitBreakers = new Map<DependencyType, CircuitBreakerState>();
  private readonly healthChecks = new Map<DependencyType, DependencyHealthCheck>();
  private readonly fallbackConfigs = new Map<DependencyType, DependencyFallbackConfig>();
  private readonly cachedResponses = new Map<string, { data: any; timestamp: Date; expiresAt: Date }>();

  constructor(private readonly telemetry: TelemetryService) {
    this.initializeConfigs();
  }

  private initializeConfigs(): void {
    Object.entries(DEFAULT_FALLBACK_CONFIGS).forEach(([dep, config]) => {
      this.fallbackConfigs.set(dep as DependencyType, config);
      this.circuitBreakers.set(dep as DependencyType, {
        dependency: dep as DependencyType,
        state: 'CLOSED',
        failureCount: 0,
        successCount: 0,
        lastStateChange: new Date(),
      });
    });
  }

  /**
   * Execute an operation with fallback handling. If the dependency fails,
   * the configured fallback strategy determines the next action.
   */
  async executeWithFallback<T>(
    dependency: DependencyType,
    operation: () => Promise<T>,
    fallbackFn?: () => Promise<T> | T,
  ): Promise<T> {
    const startTime = Date.now();
    const config = this.fallbackConfigs.get(dependency);
    const breaker = this.circuitBreakers.get(dependency);

    if (!config || !breaker) {
      this.logger.warn(`Unknown dependency: ${dependency}`);
      return operation();
    }

    if (breaker.state === 'OPEN') {
      return this.handleOpenCircuit(dependency, config, fallbackFn);
    }

    try {
      const result = await operation();
      this.recordSuccess(dependency, startTime);
      return result;
    } catch (error) {
      return this.recordFailure(dependency, error, config, fallbackFn);
    }
  }

  /**
   * Register a health check result to track dependency status.
   */
  recordHealthCheck(
    dependency: DependencyType,
    healthy: boolean,
    responseTime?: number,
    error?: string,
  ): void {
    const check: DependencyHealthCheck = {
      dependency,
      healthy,
      lastChecked: new Date(),
      responseTime,
      error,
    };

    this.healthChecks.set(dependency, check);

    if (healthy) {
      this.recordSuccess(dependency, Date.now() - (responseTime || 0));
    } else {
      void this.recordFailure(dependency, new Error(error), undefined).catch(() => undefined);
    }

    this.telemetry.recordMetric(`dependency.health.${dependency}`, healthy ? 1 : 0, {
      responseTime: responseTime || 0,
    });
  }

  /**
   * Cache a response for use as fallback data.
   */
  cacheResponse(key: string, data: any, ttl: number): void {
    const now = Date.now();
    this.cachedResponses.set(key, {
      data,
      timestamp: new Date(now),
      expiresAt: new Date(now + Math.max(0, ttl) * 1000),
    });
  }

  /**
   * Retrieve cached response if still fresh.
   */
  getCachedResponse(key: string, maxAgeSeconds?: number): any | null {
    const cached = this.cachedResponses.get(key);
    if (!cached) {
      return null;
    }

    const now = Date.now();
    if (now > cached.expiresAt.getTime()) {
      this.cachedResponses.delete(key);
      return null;
    }

    const age = (now - cached.timestamp.getTime()) / 1000;
    if (maxAgeSeconds !== undefined && age >= maxAgeSeconds) {
      this.cachedResponses.delete(key);
      return null;
    }

    return cached.data;
  }

  /**
   * Get current circuit breaker state for all dependencies.
   */
  getCircuitBreakerStatus(): CircuitBreakerState[] {
    return Array.from(this.circuitBreakers.values());
  }

  /**
   * Manually reset circuit breaker for a dependency.
   */
  resetCircuitBreaker(dependency: DependencyType): void {
    const breaker = this.circuitBreakers.get(dependency);
    if (breaker) {
      breaker.state = 'CLOSED';
      breaker.failureCount = 0;
      breaker.successCount = 0;
      breaker.lastStateChange = new Date();
      this.logger.log(`Circuit breaker reset for ${dependency}`);
    }
  }

  private recordSuccess(dependency: DependencyType, startTime: number): void {
    const breaker = this.circuitBreakers.get(dependency);
    if (!breaker) return;

    breaker.successCount++;

    if (breaker.state === 'HALF_OPEN') {
      breaker.state = 'CLOSED';
      breaker.failureCount = 0;
      breaker.lastStateChange = new Date();
      this.logger.log(`Circuit breaker for ${dependency} closed`);
    }

    this.telemetry.recordMetric(`dependency.success.${dependency}`, 1, {
      responseTime: Date.now() - startTime,
    });
  }

  private async recordFailure(
    dependency: DependencyType,
    error: Error,
    config?: DependencyFallbackConfig,
    fallbackFn?: () => Promise<any> | any,
  ): Promise<any> {
    const breaker = this.circuitBreakers.get(dependency);
    if (!breaker) {
      throw error;
    }

    breaker.failureCount++;
    const threshold = config?.circuitBreakerThreshold || 5;

    if (breaker.failureCount >= threshold) {
      breaker.state = 'OPEN';
      breaker.nextRetryAt = new Date(
        Date.now() + (config?.circuitBreakerTimeout || 30000),
      );
      breaker.lastStateChange = new Date();
      this.logger.error(`Circuit breaker for ${dependency} opened`);
    }

    this.telemetry.recordMetric(`dependency.failure.${dependency}`, 1, {
      error: error.message,
    });

    if (fallbackFn) {
      this.logger.warn(
        `Using fallback for ${dependency}: ${error.message}`,
      );
      return fallbackFn();
    }

    throw error;
  }

  private async handleOpenCircuit(
    dependency: DependencyType,
    config: DependencyFallbackConfig,
    fallbackFn?: () => Promise<any> | any,
  ): Promise<any> {
    const breaker = this.circuitBreakers.get(dependency);
    if (!breaker) {
      throw new Error(`Circuit breaker not found for ${dependency}`);
    }

    const now = new Date();
    if (breaker.nextRetryAt && now >= breaker.nextRetryAt) {
      breaker.state = 'HALF_OPEN';
      breaker.lastStateChange = now;
      this.logger.log(`Circuit breaker for ${dependency} half-opened`);
    }

    if (breaker.state === 'OPEN') {
      const strategy = config.strategy;
      this.logger.warn(
        `${dependency} circuit is OPEN, using strategy: ${strategy}`,
      );

      if (fallbackFn) {
        return fallbackFn();
      }

      if (strategy === 'queue_for_retry') {
        throw new Error(
          `${dependency} unavailable, request queued for retry`,
        );
      }

      if (strategy === 'degrade_gracefully') {
        return this.createDegradedResponse(dependency);
      }

      throw new Error(`${dependency} circuit breaker is open`);
    }

    if (fallbackFn) {
      return fallbackFn();
    }

    throw new Error(`${dependency} circuit breaker is open with no fallback`);
  }

  private createDegradedResponse(dependency: DependencyType): any {
    return {
      _degraded: true,
      _dependency: dependency,
      _timestamp: new Date(),
      message: `${dependency} is temporarily unavailable, operating in degraded mode`,
    };
  }
}
