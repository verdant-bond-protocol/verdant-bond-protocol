import { ForbiddenException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import {
  DependencyHealth,
  DependencyOverride,
  DependencyState,
  DependencyTier,
  HealthActor,
  HealthIndicator,
  HealthProbeOptions,
  HealthReport,
  PublicDependencyHealth,
  PublicHealthReport,
} from './health.interface';
import { RedisHealthIndicator } from './indicators/redis.health-indicator';
import { VersionHealthIndicator } from './indicators/version.health-indicator';
import { SorobanRpcHealthIndicator } from './indicators/soroban-rpc.health-indicator';
import { redactSecretsFromText } from '../status/status-safeguards';

const DEFAULT_PROBE_TIMEOUT_MS = 3000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_BACKOFF_MS = 25;
const DEFAULT_PUBLIC_CACHE_TTL_MS = 5000;
const ADMIN_ROLES = new Set(['admin', 'operator', 'auditor']);

const STATE_SEVERITY: Record<DependencyState, number> = {
  operational: 0,
  unknown: 1,
  degraded: 2,
  down: 3,
};

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Health check timed out after ${timeoutMs}ms`)), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function defaultPublicSummary(state: DependencyState, impactedBy: string[]): string {
  if (state === 'operational') return 'Dependency operational';
  if (state === 'degraded') {
    return impactedBy.length > 0
      ? `Dependency degraded due to upstream: ${impactedBy.join(', ')}`
      : 'Dependency degraded';
  }
  if (state === 'down') {
    return impactedBy.length > 0
      ? `Dependency unavailable due to upstream: ${impactedBy.join(', ')}`
      : 'Dependency unavailable';
  }
  return 'Dependency status unknown';
}

@Injectable()
export class HealthService implements OnModuleInit {
  private readonly logger = new Logger(HealthService.name);
  private readonly indicators: HealthIndicator[] = [];
  private readonly overrides = new Map<string, DependencyOverride>();
  private readonly startTime = Date.now();
  private cachedSnapshot?: { report: HealthReport; expiresAt: number };
  private inFlightReport?: Promise<HealthReport>;

  constructor(
    private readonly redisIndicator: RedisHealthIndicator,
    private readonly versionIndicator: VersionHealthIndicator,
    @Optional() private readonly sorobanRpcIndicator?: SorobanRpcHealthIndicator,
  ) {}

  onModuleInit(): void {
    this.registerIndicator(this.redisIndicator, true);
    this.registerIndicator(this.versionIndicator, false);
    if (this.sorobanRpcIndicator) {
      this.registerIndicator(this.sorobanRpcIndicator, true);
    }
  }

  registerIndicator(indicator: HealthIndicator, critical = false): void {
    const isCritical = critical || indicator.critical === true;
    const tier: DependencyTier = indicator.tier ?? (isCritical ? 'critical' : 'degraded-safe');
    this.indicators.push({
      name: indicator.name,
      critical: isCritical,
      tier,
      dependsOn: indicator.dependsOn ? [...indicator.dependsOn] : [],
      publicDescription: indicator.publicDescription,
      check: () => indicator.check(),
    });
    // Invalidate cached snapshot whenever topology changes
    this.cachedSnapshot = undefined;
  }

  /**
   * Backward-compatible detailed health report.
   * Executes every registered indicator with bounded timeout, retries transient
   * probe errors, applies operator overrides, and propagates dependency graph
   * impacts in O(V + E) time and O(V + E) space.
   */
  async getReport(options: HealthProbeOptions = {}): Promise<HealthReport> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
    const retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);

    const checks = this.indicators.map((indicator) =>
      this.probeIndicator(indicator, timeoutMs, maxAttempts, retryBackoffMs),
    );

    const rawDependencies = await Promise.all(checks);
    const dependencies = this.propagateDependencyStates(rawDependencies);

    return this.assembleReport(dependencies, false);
  }

  /**
   * Dependency-aware, public-safe health status (#717).
   *
   * - Single-flight request coalescing + bounded TTL snapshot cache prevents
   *   probe amplification against downstream dependencies.
   * - Retries transient indicator errors with exponential backoff.
   * - Propagates upstream dependency failures across the dependency DAG in O(V + E).
   * - Strips all raw error messages, credentials, IPs, and internal paths.
   * - Falls back to last cached snapshot if probing fails unexpectedly.
   */
  async getPublicReport(options: HealthProbeOptions = {}): Promise<PublicHealthReport> {
    const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_PUBLIC_CACHE_TTL_MS;
    const now = Date.now();

    if (!options.forceRefresh && this.cachedSnapshot && now < this.cachedSnapshot.expiresAt) {
      return this.toPublicReport(this.cachedSnapshot.report, true, false);
    }

    try {
      if (!this.inFlightReport) {
        const probeOptions: HealthProbeOptions = {
          timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
          maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          retryBackoffMs: options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS,
        };
        this.inFlightReport = this.getReport(probeOptions).finally(() => {
          this.inFlightReport = undefined;
        });
      }
      const fresh = await this.inFlightReport;
      this.cachedSnapshot = {
        report: fresh,
        expiresAt: Date.now() + Math.max(0, cacheTtlMs),
      };
      return this.toPublicReport(fresh, false, false);
    } catch (error) {
      this.logger.warn(
        `Public health probe failed unexpectedly; using stale fallback if available: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (this.cachedSnapshot) {
        return this.toPublicReport(this.cachedSnapshot.report, true, true);
      }
      return {
        schemaVersion: 1,
        status: 'down',
        timestamp: new Date().toISOString(),
        uptimeMs: Date.now() - this.startTime,
        cached: false,
        staleFallback: true,
        dependencies: [],
        impactedDependencies: [],
      };
    }
  }

  /**
   * Admin/operator-only detailed health diagnostics (#717).
   * Exposes raw indicator messages, latencies, retry counts, and override metadata.
   */
  async getDetailedReport(actor: HealthActor | undefined, options: HealthProbeOptions = {}): Promise<HealthReport> {
    this.assertAuthorized(actor);
    const report = await this.getReport({
      timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      retryBackoffMs: options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS,
    });
    return {
      ...report,
      details: {
        activeOverrides: Array.from(this.overrides.entries()).map(([name, override]) => ({
          name,
          ...override,
        })),
      },
    };
  }

  /**
   * Operator recovery control (#717): isolate or mark a dependency manually
   * (e.g., during planned maintenance or flapping upstream) and bust cache.
   */
  setDependencyOverride(
    actor: HealthActor | undefined,
    name: string,
    state: DependencyState,
    reason: string,
  ): DependencyOverride {
    this.assertAuthorized(actor);
    const override: DependencyOverride = {
      state,
      reason: redactSecretsFromText(reason),
      actor: actor!.id,
      updatedAt: new Date().toISOString(),
    };
    this.overrides.set(name, override);
    this.cachedSnapshot = undefined;
    return { ...override };
  }

  /** Rollback an active operator override and invalidate cached status. */
  clearDependencyOverride(actor: HealthActor | undefined, name: string): boolean {
    this.assertAuthorized(actor);
    const existed = this.overrides.delete(name);
    this.cachedSnapshot = undefined;
    return existed;
  }

  /** Force next public status call to bypass cache (admin-only). */
  invalidateCache(actor: HealthActor | undefined): void {
    this.assertAuthorized(actor);
    this.cachedSnapshot = undefined;
  }

  private assertAuthorized(actor: HealthActor | undefined): void {
    const hasRole = actor?.roles?.some((r) => ADMIN_ROLES.has(r.toLowerCase())) ?? false;
    if (!actor || (!actor.isAdmin && !hasRole)) {
      throw new ForbiddenException('Detailed health diagnostics and overrides require admin/operator authorization');
    }
  }

  private async probeIndicator(
    indicator: HealthIndicator,
    timeoutMs: number,
    maxAttempts: number,
    retryBackoffMs: number,
  ): Promise<DependencyHealth> {
    const override = this.overrides.get(indicator.name);
    if (override) {
      return {
        name: indicator.name,
        state: override.state,
        message: `Operator override: ${override.reason}`,
        latencyMs: 0,
        lastCheckedAt: override.updatedAt,
        critical: indicator.critical,
        tier: indicator.tier,
        dependsOn: indicator.dependsOn ? [...indicator.dependsOn] : [],
        impactedBy: [],
        attempts: 0,
        overridden: true,
        publicDescription: indicator.publicDescription,
      };
    }

    const start = Date.now();
    let lastErrorMessage = 'Unknown error';
    let attempts = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      try {
        const health = await withTimeout(
          Promise.resolve().then(() => indicator.check()),
          timeoutMs,
        );
        return {
          ...health,
          name: indicator.name,
          critical: indicator.critical,
          tier: health.tier ?? indicator.tier,
          dependsOn: indicator.dependsOn ? [...indicator.dependsOn] : health.dependsOn ?? [],
          impactedBy: [],
          attempts: health.attempts ?? attempts,
          latencyMs: health.latencyMs ?? Date.now() - start,
          lastCheckedAt: health.lastCheckedAt ?? new Date().toISOString(),
          publicDescription: health.publicDescription ?? indicator.publicDescription,
        };
      } catch (error) {
        lastErrorMessage = error instanceof Error ? error.message : 'Unknown error';
        this.logger.warn(
          `Health indicator ${indicator.name} failed (attempt ${attempt}/${maxAttempts}): ${lastErrorMessage}`,
        );
        if (attempt < maxAttempts && retryBackoffMs > 0) {
          const delay = retryBackoffMs * Math.pow(2, attempt - 1);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    return {
      name: indicator.name,
      state: 'down',
      message: lastErrorMessage,
      latencyMs: Date.now() - start,
      lastCheckedAt: new Date().toISOString(),
      critical: indicator.critical,
      tier: indicator.tier,
      dependsOn: indicator.dependsOn ? [...indicator.dependsOn] : [],
      impactedBy: [],
      attempts,
      publicDescription: indicator.publicDescription,
    };
  }

  /**
   * Propagates upstream dependency failures through the dependency graph.
   * Uses memoized DFS with cycle detection so cyclic declarations never infinite-loop.
   *
   * Complexity:
   *  - Time:  O(V + E) where V = indicators, E = total `dependsOn` edges
   *  - Space: O(V + E) for lookup map, memoized results, and visiting stack
   */
  private propagateDependencyStates(dependencies: DependencyHealth[]): DependencyHealth[] {
    const byName = new Map<string, DependencyHealth>();
    for (const dep of dependencies) {
      byName.set(dep.name, dep);
    }

    const memo = new Map<string, { state: DependencyState; impactedBy: string[] }>();
    const visiting = new Set<string>();

    const resolve = (name: string): { state: DependencyState; impactedBy: string[] } => {
      const cached = memo.get(name);
      if (cached) return cached;

      const node = byName.get(name);
      if (!node) return { state: 'unknown', impactedBy: [] };
      if (visiting.has(name)) {
        // Cycle detected: do not recurse infinitely; use own probed state.
        return { state: node.state, impactedBy: [] };
      }

      visiting.add(name);
      let effectiveState: DependencyState = node.state;
      const impacted = new Set<string>();

      for (const upstreamName of node.dependsOn ?? []) {
        const upstreamNode = byName.get(upstreamName);
        if (!upstreamNode) continue;
        const upstreamResolved = resolve(upstreamName);
        if (upstreamResolved.state === 'down' || upstreamResolved.state === 'degraded') {
          impacted.add(upstreamName);
          for (const root of upstreamResolved.impactedBy) {
            impacted.add(root);
          }
          const propagated: DependencyState =
            upstreamResolved.state === 'down' && upstreamNode.critical === true && node.critical === true
              ? 'down'
              : 'degraded';
          if (STATE_SEVERITY[propagated] > STATE_SEVERITY[effectiveState]) {
            effectiveState = propagated;
          }
        }
      }

      visiting.delete(name);
      const resolved = { state: effectiveState, impactedBy: Array.from(impacted) };
      memo.set(name, resolved);
      return resolved;
    };

    return dependencies.map((dep) => {
      const resolved = resolve(dep.name);
      return {
        ...dep,
        state: resolved.state,
        impactedBy: resolved.impactedBy,
      };
    });
  }

  private assembleReport(dependencies: DependencyHealth[], cached: boolean): HealthReport {
    const hasDownCritical = dependencies.some((d) => d.critical === true && d.state === 'down');
    const hasImpaired = dependencies.some((d) => d.state !== 'operational');

    let status: HealthReport['status'] = 'healthy';
    if (hasDownCritical) {
      status = 'down';
    } else if (hasImpaired) {
      status = 'degraded';
    }

    return {
      status,
      timestamp: new Date().toISOString(),
      uptimeMs: Date.now() - this.startTime,
      dependencies,
      cached,
    };
  }

  private toPublicReport(report: HealthReport, cached: boolean, staleFallback: boolean): PublicHealthReport {
    const dependencies: PublicDependencyHealth[] = report.dependencies.map((dep) => {
      const impactedBy = dep.impactedBy ?? [];
      const summary = redactSecretsFromText(defaultPublicSummary(dep.state, impactedBy));
      return {
        name: dep.name,
        state: dep.state,
        tier: dep.tier ?? (dep.critical ? 'critical' : 'degraded-safe'),
        summary,
        dependsOn: dep.dependsOn ?? [],
        impactedBy,
        lastCheckedAt: dep.lastCheckedAt,
        ...(dep.overridden ? { overridden: true } : {}),
      };
    });

    const impactedDependencies = dependencies
      .filter((d) => d.state !== 'operational')
      .map((d) => d.name);

    return {
      schemaVersion: 1,
      status: report.status,
      timestamp: report.timestamp,
      uptimeMs: report.uptimeMs ?? Date.now() - this.startTime,
      cached,
      staleFallback,
      dependencies,
      impactedDependencies,
    };
  }
}
