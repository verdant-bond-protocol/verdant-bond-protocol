import { ForbiddenException } from '@nestjs/common';
import { HealthService } from './health.service';
import { HealthIndicator, DependencyHealth } from './health.interface';
import { SorobanRpcHealthIndicator } from './indicators/soroban-rpc.health-indicator';

function stubIndicator(
  name: string,
  result: DependencyHealth | Error,
  critical = false,
): HealthIndicator {
  return {
    name,
    critical,
    check: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function makeService(
  indicators: Array<HealthIndicator>,
): HealthService {
  const service = new HealthService(
    { name: 'redis', critical: true, check: async () => ({ name: 'redis', state: 'operational' }) } as any,
    { name: 'version', critical: false, check: async () => ({ name: 'version', state: 'operational' }) } as any,
  );
  for (const ind of indicators) service.registerIndicator(ind, ind.critical);
  return service;
}

describe('HealthService.getReport', () => {
  it('healthy: all operational dependencies reports healthy with an entry each', async () => {
    const service = makeService([
      stubIndicator('db', { name: 'db', state: 'operational' }, true) as any,
      stubIndicator('cache', { name: 'cache', state: 'operational' }, false) as any,
    ]);
    const report = await service.getReport();

    expect(report.status).toBe('healthy');
    expect(report.dependencies.map((d) => d.name).sort()).toEqual(['cache', 'db']);
    expect(report.timestamp).toBeTruthy();
    expect(typeof report.uptimeMs).toBe('number');
  });

  it('down: a critical dependency being down reports overall down', async () => {
    const service = makeService([
      stubIndicator('db', { name: 'db', state: 'down', message: 'connection refused' }, true) as any,
      stubIndicator('cache', { name: 'cache', state: 'operational' }, false) as any,
    ]);
    const report = await service.getReport();

    expect(report.status).toBe('down');
    expect(report.dependencies.find((d) => d.name === 'db')?.state).toBe('down');
  });

  it('degraded: a non-critical dependency being down degrades but does not take the service down', async () => {
    const service = makeService([
      stubIndicator('db', { name: 'db', state: 'operational' }, true) as any,
      stubIndicator('search', { name: 'search', state: 'down' }, false) as any,
    ]);
    const report = await service.getReport();

    expect(report.status).toBe('degraded');
  });

  it('failure path: an indicator that throws is surfaced as down rather than crashing the report', async () => {
    const service = makeService([
      stubIndicator('flaky', new Error('boom'), true) as any,
    ]);
    const report = await service.getReport();

    expect(report.status).toBe('down');
    expect(report.dependencies[0]).toMatchObject({
      name: 'flaky',
      state: 'down',
      message: 'boom',
    });
  });

  it('regression: report is produced even when every indicator throws', async () => {
    const service = makeService([
      stubIndicator('a', new Error('x'), true) as any,
      stubIndicator('b', new Error('y'), false) as any,
    ]);
    const report = await service.getReport();

    expect(report.dependencies).toHaveLength(2);
    expect(report.status).toBe('down');
  });
});

describe('HealthService indicator registration', () => {
  it('registerIndicator wires the critical flag through to the report', async () => {
    const service = makeService([
      { name: 'x', critical: false, check: async () => ({ name: 'x', state: 'down' }) } as any,
    ]);
    // registered without the critical flag -> non-critical -> degraded
    const report = await service.getReport();
    expect(report.status).toBe('degraded');

    const service2 = makeService([]);
    service2.registerIndicator(
      { name: 'y', check: async () => ({ name: 'y', state: 'down' }) } as any,
      true,
    );
    expect((await service2.getReport()).status).toBe('down');
  });

  it('onModuleInit registers the built-in redis and version indicators', () => {
    const service = new HealthService(
      { name: 'redis', critical: true, check: async () => ({ name: 'redis', state: 'operational' }) } as any,
      { name: 'version', critical: false, check: async () => ({ name: 'version', state: 'operational' }) } as any,
    );
    service.onModuleInit();
    // redis + version
    expect((service as any).indicators).toHaveLength(2);
    expect((service as any).indicators[0].name).toBe('redis');
  });
});

describe('Dependency-aware public health status (#717)', () => {
  const ADMIN = { id: 'GADMIN', isAdmin: true };
  const INVESTOR = { id: 'GUSER', roles: ['investor'] };

  it('propagates upstream dependency failures across the dependency graph and handles cycles safely', async () => {
    const service = makeService([
      { name: 'soroban-rpc', critical: true, check: async () => ({ name: 'soroban-rpc', state: 'down', message: 'rpc down' }) },
      { name: 'bond-service', critical: true, dependsOn: ['soroban-rpc'], check: async () => ({ name: 'bond-service', state: 'operational' }) },
      { name: 'portfolio-view', critical: false, dependsOn: ['bond-service'], check: async () => ({ name: 'portfolio-view', state: 'operational' }) },
      // Deliberate cycle between cycle-a and cycle-b must terminate cleanly
      { name: 'cycle-a', critical: false, dependsOn: ['cycle-b'], check: async () => ({ name: 'cycle-a', state: 'operational' }) },
      { name: 'cycle-b', critical: false, dependsOn: ['cycle-a'], check: async () => ({ name: 'cycle-b', state: 'operational' }) },
    ]);

    const pub = await service.getPublicReport({ forceRefresh: true, maxAttempts: 1 });
    expect(pub.status).toBe('down');
    expect(pub.dependencies.find((d) => d.name === 'bond-service')).toMatchObject({
      state: 'down',
      impactedBy: ['soroban-rpc'],
    });
    expect(pub.dependencies.find((d) => d.name === 'portfolio-view')).toMatchObject({
      state: 'degraded',
      impactedBy: expect.arrayContaining(['bond-service', 'soroban-rpc']),
    });
    expect(pub.dependencies.find((d) => d.name === 'cycle-a')?.state).toBe('operational');
    expect(pub.impactedDependencies).toEqual(expect.arrayContaining(['soroban-rpc', 'bond-service', 'portfolio-view']));
  });

  it('strictly redacts raw error messages and secrets from the public health surface', async () => {
    const leakedSecret = 'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const service = makeService([
      stubIndicator(
        'redis',
        new Error(`connect ECONNREFUSED postgres://admin:pass@10.0.0.5:5432/db seed=${leakedSecret}`),
        true,
      ),
    ]);

    const pub = await service.getPublicReport({ maxAttempts: 1, retryBackoffMs: 0 });
    const serialized = JSON.stringify(pub);

    expect(pub.status).toBe('down');
    expect(serialized).not.toContain('postgres://');
    expect(serialized).not.toContain('10.0.0.5');
    expect(serialized).not.toContain(leakedSecret);
    expect(pub.dependencies[0].summary).toBe('Dependency unavailable');
  });

  it('retries transient indicator failures and recovers cleanly; times out hung probes', async () => {
    let calls = 0;
    const service = makeService([
      {
        name: 'flaky-rpc',
        critical: true,
        check: async () => {
          calls += 1;
          if (calls === 1) throw new Error('ECONNRESET');
          return { name: 'flaky-rpc', state: 'operational' };
        },
      },
      {
        name: 'hung-optional',
        critical: false,
        check: () => new Promise<DependencyHealth>(() => undefined),
      },
    ]);

    const report = await service.getDetailedReport(ADMIN, {
      timeoutMs: 20,
      maxAttempts: 2,
      retryBackoffMs: 5,
    });

    expect(report.status).toBe('degraded');
    expect(report.dependencies.find((d) => d.name === 'flaky-rpc')).toMatchObject({
      state: 'operational',
      attempts: 2,
    });
    expect(report.dependencies.find((d) => d.name === 'hung-optional')).toMatchObject({
      state: 'down',
      attempts: 2,
    });
  });

  it('coalesces concurrent public probes (single-flight) and serves bounded TTL cache', async () => {
    let probeCalls = 0;
    const service = makeService([
      {
        name: 'redis',
        critical: true,
        check: async () => {
          probeCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { name: 'redis', state: 'operational' };
        },
      },
    ]);

    const [p1, p2] = await Promise.all([
      service.getPublicReport({ cacheTtlMs: 5000 }),
      service.getPublicReport({ cacheTtlMs: 5000 }),
    ]);
    expect(probeCalls).toBe(1);
    expect(p1.cached).toBe(false);
    expect(p2.cached).toBe(false);

    const p3 = await service.getPublicReport({ cacheTtlMs: 5000 });
    expect(probeCalls).toBe(1);
    expect(p3.cached).toBe(true);
  });

  it('enforces authorization for detailed diagnostics and supports operator override/rollback recovery', async () => {
    const service = makeService([
      stubIndicator('redis', { name: 'redis', state: 'down', message: 'socket closed' }, true),
    ]);

    await expect(service.getDetailedReport(INVESTOR)).rejects.toThrow(ForbiddenException);
    expect(() => service.setDependencyOverride(INVESTOR, 'redis', 'degraded', 'maintenance')).toThrow(ForbiddenException);
    expect(() => service.clearDependencyOverride(INVESTOR, 'redis')).toThrow(ForbiddenException);
    expect(() => service.invalidateCache(INVESTOR)).toThrow(ForbiddenException);

    // Operator overrides flapping dependency during planned failover
    service.setDependencyOverride(ADMIN, 'redis', 'degraded', 'failover in progress');
    const duringOverride = await service.getPublicReport();
    expect(duringOverride.status).toBe('degraded');
    expect(duringOverride.dependencies[0].overridden).toBe(true);

    // Rollback override -> live state resumes
    expect(service.clearDependencyOverride(ADMIN, 'redis')).toBe(true);
    const afterRollback = await service.getPublicReport();
    expect(afterRollback.status).toBe('down');
    expect(afterRollback.dependencies[0].overridden).toBeUndefined();
  });

  describe('SorobanRpcHealthIndicator (JSON-RPC 2.0 getHealth)', () => {
    const NOW = 1_784_671_500_000; // ms

    it('reports operational when Soroban getHealth returns healthy with fresh ledger', async () => {
      const fetchFn = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: '2.0',
          id: 1,
          result: {
            status: 'healthy',
            latestLedger: 3730763,
            oldestLedger: 3609804,
            latestLedgerCloseTime: String(Math.floor(NOW / 1000) - 5),
            ledgerRetentionWindow: 120960,
          },
        }),
      });

      const indicator = new SorobanRpcHealthIndicator({
        rpcUrl: 'https://soroban-testnet.stellar.org',
        fetchFn,
        nowMs: () => NOW,
      });

      const health = await indicator.check();
      expect(health.state).toBe('operational');
      expect(health.message).toContain('3730763');
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('reports degraded when latestLedgerCloseTime exceeds maxLedgerLagSec', async () => {
      const fetchFn = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: '2.0',
          id: 1,
          result: {
            status: 'healthy',
            latestLedger: 100,
            oldestLedger: 50,
            latestLedgerCloseTime: String(Math.floor(NOW / 1000) - 180),
          },
        }),
      });

      const indicator = new SorobanRpcHealthIndicator({
        fetchFn,
        maxLedgerLagSec: 60,
        nowMs: () => NOW,
      });

      const health = await indicator.check();
      expect(health.state).toBe('degraded');
      expect(health.message).toContain('stale');
    });

    it('retries transient HTTP 503 and recovers; does not retry terminal HTTP 400', async () => {
      const retryFetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: 200 } }),
        });

      const indicator = new SorobanRpcHealthIndicator({
        fetchFn: retryFetch,
        maxAttempts: 2,
        retryBackoffMs: 1,
      });
      const recovered = await indicator.check();
      expect(recovered.state).toBe('operational');
      expect(recovered.attempts).toBe(2);

      const terminalFetch = jest.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({}) });
      const terminalIndicator = new SorobanRpcHealthIndicator({
        fetchFn: terminalFetch,
        maxAttempts: 3,
        retryBackoffMs: 1,
      });
      const failed = await terminalIndicator.check();
      expect(failed.state).toBe('down');
      expect(failed.attempts).toBe(1);
    });
  });
});
