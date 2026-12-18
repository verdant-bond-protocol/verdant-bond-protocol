export type DependencyType =
  | 'stellar_rpc'
  | 'oracle_feed'
  | 'ipfs_gateway'
  | 'cache_redis'
  | 'primary_db'
  | 'webhook_service'
  | 'email_service';

export type FallbackStrategy = 'read_cache' | 'stale_data' | 'circuit_break' | 'queue_for_retry' | 'degrade_gracefully';

export interface DependencyFallbackConfig {
  dependency: DependencyType;
  strategy: FallbackStrategy;
  ttl?: number;
  maxStalenessSeconds?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerTimeout?: number;
  priority?: number;
  criticalPath?: boolean;
}

export interface DependencyHealthCheck {
  dependency: DependencyType;
  healthy: boolean;
  lastChecked: Date;
  responseTime?: number;
  error?: string;
}

export const DEFAULT_FALLBACK_CONFIGS: Record<DependencyType, DependencyFallbackConfig> = {
  stellar_rpc: {
    dependency: 'stellar_rpc',
    strategy: 'queue_for_retry',
    circuitBreakerThreshold: 5,
    circuitBreakerTimeout: 30000,
    priority: 1,
    criticalPath: true,
  },
  oracle_feed: {
    dependency: 'oracle_feed',
    strategy: 'stale_data',
    maxStalenessSeconds: 3600,
    priority: 2,
    criticalPath: true,
  },
  ipfs_gateway: {
    dependency: 'ipfs_gateway',
    strategy: 'read_cache',
    ttl: 86400,
    priority: 3,
  },
  cache_redis: {
    dependency: 'cache_redis',
    strategy: 'degrade_gracefully',
    priority: 4,
  },
  primary_db: {
    dependency: 'primary_db',
    strategy: 'circuit_break',
    circuitBreakerThreshold: 3,
    circuitBreakerTimeout: 60000,
    priority: 1,
    criticalPath: true,
  },
  webhook_service: {
    dependency: 'webhook_service',
    strategy: 'queue_for_retry',
    priority: 5,
  },
  email_service: {
    dependency: 'email_service',
    strategy: 'queue_for_retry',
    priority: 6,
  },
};

export interface CircuitBreakerState {
  dependency: DependencyType;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  failureCount: number;
  successCount: number;
  lastStateChange: Date;
  nextRetryAt?: Date;
}
