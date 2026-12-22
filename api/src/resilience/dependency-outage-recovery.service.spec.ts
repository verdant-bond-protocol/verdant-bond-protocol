import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TelemetryService } from '../common/services/telemetry.service';
import { DependencyFallbackService } from './dependency-fallback.service';
import { DependencyOutageRecoveryService } from './dependency-outage-recovery.service';

describe('DependencyOutageRecoveryService (#654)', () => {
  let service: DependencyOutageRecoveryService;

  const adminActor = { id: 'admin-1', roles: ['ADMIN'] };
  const userActor = { id: 'user-1', roles: ['INVESTOR'] };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        DependencyFallbackService,
        DependencyOutageRecoveryService,
        { provide: TelemetryService, useValue: { recordMetric: jest.fn() } },
      ],
    }).compile();

    service = module.get(DependencyOutageRecoveryService);
  });

  it('returns normal operational metadata when dependency succeeds and caches response', async () => {
    const res = await service.executeWithOutageMetadata(
      'oracle_feed',
      async () => ({ price: '12.50' }),
      { cacheKey: 'oracle:price', cacheTtlSeconds: 120 },
    );

    expect(res.degraded).toBe(false);
    expect(res.stale).toBe(false);
    expect(res.data).toEqual({ price: '12.50' });
    expect(service.getOutageSummary().overallStatus).toBe('operational');
  });

  it('serves stale cached fallback with metadata when dependency fails after caching', async () => {
    await service.executeWithOutageMetadata(
      'oracle_feed',
      async () => ({ price: '12.50' }),
      { cacheKey: 'oracle:price', cacheTtlSeconds: 120 },
    );

    const degraded = await service.executeWithOutageMetadata(
      'oracle_feed',
      async () => {
        throw new Error('Oracle timeout');
      },
      { cacheKey: 'oracle:price', maxStalenessSeconds: 3600 },
    );

    expect(degraded.degraded).toBe(true);
    expect(degraded.stale).toBe(true);
    expect(degraded.data).toEqual({ price: '12.50' });
    expect(degraded.cachedAt).not.toBeNull();
  });

  it('surfaces outage summary and recovers cleanly via authorized probe', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(
        service.executeWithOutageMetadata('stellar_rpc', async () => {
          throw new Error('RPC 503');
        }),
      ).rejects.toThrow();
    }

    const summary = service.getOutageSummary();
    expect(summary.overallStatus).toBe('outage');
    expect(summary.criticalOutage).toBe(true);

    await expect(
      service.probeAndRecover('stellar_rpc', async () => true, userActor),
    ).rejects.toThrow(ForbiddenException);

    const stillDown = await service.probeAndRecover('stellar_rpc', async () => false, adminActor);
    expect(stillDown.recovered).toBe(false);

    const recovered = await service.probeAndRecover('stellar_rpc', async () => true, adminActor);
    expect(recovered.recovered).toBe(true);
    expect(recovered.state).toBe('CLOSED');

    const idempotent = await service.probeAndRecover('stellar_rpc', async () => true, adminActor);
    expect(idempotent.alreadyHealthy).toBe(true);
    expect(service.getOutageSummary().overallStatus).toBe('operational');
  });
});
