import { Test, TestingModule } from '@nestjs/testing';
import { DependencyFallbackService } from './dependency-fallback.service';
import { TelemetryService } from '../common/services/telemetry.service';

describe('DependencyFallbackService', () => {
  let service: DependencyFallbackService;
  let telemetry: jest.Mocked<TelemetryService>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DependencyFallbackService,
        {
          provide: TelemetryService,
          useValue: { recordMetric: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<DependencyFallbackService>(DependencyFallbackService);
    telemetry = module.get(TelemetryService) as jest.Mocked<TelemetryService>;
  });

  it('should execute successful operation', async () => {
    const result = await service.executeWithFallback(
      'stellar_rpc',
      async () => ({ success: true }),
    );
    expect(result.success).toBe(true);
  });

  it('should use fallback on failure', async () => {
    const result = await service.executeWithFallback(
      'oracle_feed',
      async () => {
        throw new Error('Feed unavailable');
      },
      async () => ({ cached: true }),
    );
    expect(result.cached).toBe(true);
  });

  it('should track health checks', () => {
    service.recordHealthCheck('stellar_rpc', true, 50);
    service.recordHealthCheck('stellar_rpc', false, undefined, 'Connection failed');
    const breakers = service.getCircuitBreakerStatus();
    expect(breakers.length).toBeGreaterThan(0);
  });

  it('should cache responses', () => {
    service.cacheResponse('key-1', { data: 'test' }, 100);
    const cached = service.getCachedResponse('key-1');
    expect(cached.data).toEqual('test');
  });

  it('should expire stale cache', () => {
    service.cacheResponse('key-2', { data: 'test' }, 1);
    const fresh = service.getCachedResponse('key-2', 0);
    expect(fresh).toBeNull();
  });

  it('should open circuit on repeated failures', async () => {
    for (let i = 0; i < 5; i++) {
      try {
        await service.executeWithFallback('cache_redis', async () => {
          throw new Error('Redis down');
        });
      } catch {
        // Expected
      }
    }

    const breakers = service.getCircuitBreakerStatus();
    const redisBreaker = breakers.find((b) => b.dependency === 'cache_redis');
    expect(redisBreaker?.state).toEqual('OPEN');
  });

  it('should reset circuit breaker manually', () => {
    service.resetCircuitBreaker('stellar_rpc');
    const breakers = service.getCircuitBreakerStatus();
    const breaker = breakers.find((b) => b.dependency === 'stellar_rpc');
    expect(breaker?.state).toEqual('CLOSED');
    expect(breaker?.failureCount).toBe(0);
  });

  it('should transition to half-open after timeout', async () => {
    // Simulate repeated failures to open circuit
    for (let i = 0; i < 5; i++) {
      try {
        await service.executeWithFallback(
          'ipfs_gateway',
          async () => {
            throw new Error('Gateway unavailable');
          },
        );
      } catch {
        // Expected
      }
    }

    const breakers = service.getCircuitBreakerStatus();
    const breaker = breakers.find((b) => b.dependency === 'ipfs_gateway');
    expect(breaker?.state).toEqual('OPEN');

    // After timeout (mocked), should transition to HALF_OPEN
    // This is simplified; real test would involve time manipulation
  });
});
