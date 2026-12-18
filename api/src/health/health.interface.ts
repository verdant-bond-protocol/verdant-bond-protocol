export type DependencyState = 'operational' | 'degraded' | 'down' | 'unknown';

export type DependencyTier = 'critical' | 'degraded-safe' | 'informational';

export interface DependencyHealth {
  name: string;
  state: DependencyState;
  message?: string;
  latencyMs?: number;
  lastCheckedAt?: string;
  critical?: boolean;
  tier?: DependencyTier;
  /** Upstream dependency names that this component depends on. */
  dependsOn?: string[];
  /** Upstream dependencies currently causing transitive degradation/outage. */
  impactedBy?: string[];
  /** Number of probe attempts executed for this result. */
  attempts?: number;
  /** Whether an operator override is currently active for this dependency. */
  overridden?: boolean;
  /** Public-safe human description shown on unauthenticated status surfaces. */
  publicDescription?: string;
}

export interface HealthReport {
  status: 'healthy' | 'degraded' | 'down';
  timestamp: string;
  uptimeMs?: number;
  version?: string;
  dependencies: DependencyHealth[];
  details?: Record<string, unknown>;
  /** True if served from the bounded TTL snapshot cache. */
  cached?: boolean;
}

export interface PublicDependencyHealth {
  name: string;
  state: DependencyState;
  tier: DependencyTier;
  summary: string;
  dependsOn: string[];
  impactedBy: string[];
  lastCheckedAt?: string;
  overridden?: boolean;
}

export interface PublicHealthReport {
  schemaVersion: 1;
  status: 'healthy' | 'degraded' | 'down';
  timestamp: string;
  uptimeMs: number;
  cached: boolean;
  staleFallback: boolean;
  dependencies: PublicDependencyHealth[];
  impactedDependencies: string[];
}

export interface HealthProbeOptions {
  /** Per-indicator probe timeout in ms. Default 3000. */
  timeoutMs?: number;
  /** Maximum attempts per indicator on transient errors. Default 2. */
  maxAttempts?: number;
  /** Base exponential backoff between retries in ms. Default 25. */
  retryBackoffMs?: number;
  /** Snapshot cache TTL in ms for public probes. Default 5000. */
  cacheTtlMs?: number;
  /** Bypass snapshot cache and force a fresh probe. */
  forceRefresh?: boolean;
}

export interface HealthActor {
  id: string;
  isAdmin?: boolean;
  roles?: readonly string[];
}

export interface DependencyOverride {
  state: DependencyState;
  reason: string;
  actor: string;
  updatedAt: string;
}

export interface HealthIndicator {
  name: string;
  critical?: boolean;
  tier?: DependencyTier;
  dependsOn?: string[];
  publicDescription?: string;
  check(): Promise<DependencyHealth>;
}
