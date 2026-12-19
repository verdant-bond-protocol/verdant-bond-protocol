import { StatusService } from './status.service';
import type { PublicDependencyHealth, PublicHealthReport } from '../health/health.interface';

const dep = (overrides: Partial<PublicDependencyHealth>): PublicDependencyHealth => ({
  name: 'soroban-rpc',
  state: 'operational',
  tier: 'critical',
  summary: 'Operating normally.',
  dependsOn: [],
  impactedBy: [],
  ...overrides,
});

const report = (dependencies: PublicDependencyHealth[], extra: Partial<PublicHealthReport> = {}): PublicHealthReport => ({
  schemaVersion: 1,
  status: 'healthy',
  timestamp: '2026-01-01T00:00:00.000Z',
  uptimeMs: 1,
  cached: false,
  staleFallback: false,
  dependencies,
  impactedDependencies: [],
  ...extra,
});

function makeService(getPublicReport: () => Promise<PublicHealthReport>) {
  const redis = { isHealthy: () => true } as any;
  const oracleIncidents = { findMany: jest.fn(async () => ({ data: [], meta: {} })) } as any;
  const health = { getPublicReport: jest.fn(getPublicReport) };
  return { service: new StatusService(redis, oracleIncidents, health as any), health };
}

describe('StatusService dependency-aware public status (#668)', () => {
  it('lists live dependencies as components and stays healthy when all are operational', async () => {
    const { service } = makeService(async () => report([dep({}), dep({ name: 'redis' })]));
    const status = await service.getPublicStatus();

    expect(status.overallStatus).toBe('healthy');
    expect(status.components.map((c) => [c.name, c.status])).toEqual([
      ['cache', 'operational'],
      ['soroban-rpc', 'operational'],
      ['redis', 'operational'],
    ]);
  });

  it('a critical dependency that is down shows down; a degraded-safe one only degrades', async () => {
    const { service } = makeService(async () =>
      report([dep({ state: 'down' }), dep({ name: 'price-feed', tier: 'degraded-safe', state: 'down' })]),
    );
    const status = await service.getPublicStatus();

    expect(status.overallStatus).toBe('degraded');
    expect(status.components.find((c) => c.name === 'soroban-rpc')!.status).toBe('down');
    expect(status.components.find((c) => c.name === 'price-feed')!.status).toBe('degraded');
  });

  it('names the upstream that took a dependency down', async () => {
    const { service } = makeService(async () =>
      report([
        dep({ name: 'database', state: 'down' }),
        dep({ name: 'indexer', state: 'down', dependsOn: ['database'], impactedBy: ['database'], summary: 'Unavailable due to upstream dependency.' }),
      ]),
    );
    const indexer = (await service.getPublicStatus()).components.find((c) => c.name === 'indexer')!;
    expect(indexer).toMatchObject({ status: 'down', publicNotice: 'Affected by database.' });
  });

  it('reports an unknown state as degraded and leaves informational dependencies out', async () => {
    const { service } = makeService(async () =>
      report([dep({ state: 'unknown' }), dep({ name: 'version', tier: 'informational', state: 'down' })]),
    );
    const status = await service.getPublicStatus();
    expect(status.components.find((c) => c.name === 'soroban-rpc')!.status).toBe('degraded');
    expect(status.components.some((c) => c.name === 'version')).toBe(false);
  });

  it('an operator override still wins over the live state', async () => {
    const { service } = makeService(async () => report([dep({ state: 'down' })]));
    service.setComponentStatus('soroban-rpc', 'maintenance', 'Planned RPC upgrade.');
    const rpc = (await service.getPublicStatus()).components.find((c) => c.name === 'soroban-rpc')!;
    expect(rpc).toMatchObject({ status: 'maintenance', publicNotice: 'Planned RPC upgrade.' });
  });

  it('shows a single degraded component when dependency checks are unavailable', async () => {
    const failing = makeService(async () => {
      throw new Error('postgres://admin:secret@10.0.0.4/db unreachable');
    });
    const fallback = makeService(async () => report([], { status: 'down', staleFallback: true }));

    for (const { service } of [failing, fallback]) {
      const status = await service.getPublicStatus();
      expect(status.overallStatus).toBe('degraded');
      expect(status.components.find((c) => c.name === 'dependency-checks')).toMatchObject({ status: 'degraded' });
      expect(JSON.stringify(status)).not.toMatch(/secret|10\.0\.0\.4/);
    }
  });

  it('works without a health service, as before', async () => {
    const redis = { isHealthy: () => true } as any;
    const oracleIncidents = { findMany: jest.fn(async () => ({ data: [], meta: {} })) } as any;
    const status = await new StatusService(redis, oracleIncidents).getPublicStatus();
    expect(status.components.map((c) => c.name)).toEqual(['cache']);
  });
});
