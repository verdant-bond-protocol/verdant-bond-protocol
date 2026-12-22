import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { nativeToScVal } from '@stellar/stellar-sdk';
import { ReleaseGateService } from './release-gate.service';
import {
  canManageReleaseGate,
  ReleaseGateStatus,
  SUPPORTED_CONTRACT_SCHEMA_VERSION,
} from './release-gate.interface';
import { StatusController } from '../status.controller';
import { MigrationSafetyService } from '../../migrations/migration-safety.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../../common/decorators/permissions.decorator';
import { Permission, Role } from '../../auth/rbac';
import { ContractException, StableErrorCode } from '../../stellar/contract-errors';

describe('Release readiness gate checks (#737)', () => {
  const MOCK_ADDR = {
    BOND: 'CAAAABONDISSUERADDRESS1234567890',
    COUPON: 'CAACOUPONENGINEADDRESS1234567890',
    DEX: 'CAADEXROUTERADDRESS1234567890',
    ORACLE: 'CAAORACLECONSUMERADDRESS1234567890',
    CREDIT: 'CAACREDITRETIREMENTADDRESS1234567890',
    REGISTRY: 'CAAPROJECTREGISTRYADDRESS1234567890',
    GOV: 'CAAAGOVERNANCEADDRESS1234567890',
  };

  const adminActor = {
    walletAddress: 'GADMINOPERATOR123',
    roles: [Role.MAINTAINER],
    permissions: [Permission.MANAGE_INCIDENTS],
  };

  const investorActor = {
    walletAddress: 'GINVESTOR123',
    roles: [Role.INVESTOR],
    permissions: [Permission.SUBSCRIBE_BOND],
  };

  let mockConfigService: Record<string, jest.Mock>;
  let mockContractService: { simulateCall: jest.Mock };
  let migrationSafety: MigrationSafetyService;
  let mockStatusService: { getPublicStatus: jest.Mock };
  let service: ReleaseGateService;

  beforeEach(async () => {
    process.env.GOVERNANCE_CONTRACT_ADDRESS = MOCK_ADDR.GOV;
    mockConfigService = {
      getBondIssuerAddress: jest.fn().mockReturnValue(MOCK_ADDR.BOND),
      getCouponEngineAddress: jest.fn().mockReturnValue(MOCK_ADDR.COUPON),
      getDexRouterAddress: jest.fn().mockReturnValue(MOCK_ADDR.DEX),
      getOracleConsumerAddress: jest.fn().mockReturnValue(MOCK_ADDR.ORACLE),
      getCreditRetirementAddress: jest.fn().mockReturnValue(MOCK_ADDR.CREDIT),
      getProjectRegistryAddress: jest.fn().mockReturnValue(MOCK_ADDR.REGISTRY),
    };

    mockContractService = {
      simulateCall: jest.fn().mockImplementation(async ({ method }) => {
        if (method === 'schema_version') {
          return nativeToScVal(SUPPORTED_CONTRACT_SCHEMA_VERSION, { type: 'u32' });
        }
        if (method === 'get_migration_window') {
          return nativeToScVal({ is_active: false });
        }
        return nativeToScVal(true);
      }),
    };

    migrationSafety = new MigrationSafetyService();
    migrationSafety.register({
      id: 'mig-001',
      description: 'Add delivery receipt index',
      rollback: 'DROP INDEX IF EXISTS notification_delivery_receipts_user_idx;',
      dryRun: async () => [{ target: 'notification_delivery_receipts', estimate: 10, detail: 'index creation' }],
      apply: async () => ({}),
      postChecks: [{ name: 'index-exists', check: async () => null }],
    });
    await migrationSafety.run('mig-001', { dryRun: true });

    mockStatusService = {
      getPublicStatus: jest.fn().mockResolvedValue({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        overallStatus: 'healthy',
        components: [{ name: 'cache', status: 'operational', description: 'ok' }],
        incidents: [],
        maintenanceWindows: [],
      }),
    };

    service = new ReleaseGateService(
      mockConfigService as any,
      mockContractService as any,
      migrationSafety,
      mockStatusService as any,
    );
  });

  describe('normal paths', () => {
    it('returns GO when contracts, storage fixtures, migrations, and protocol status all pass', async () => {
      const report = await service.evaluateReadinessGate(
        { forceRefresh: true, releaseMigrationIds: ['mig-001'] },
        adminActor,
      );

      expect(report.decision).toBe('GO');
      expect(report.gateStatus).toBe(ReleaseGateStatus.COMPATIBLE);
      expect(report.blockingFailures).toHaveLength(0);
      expect(report.warnings).toHaveLength(0);
      expect(report.migrationReadiness?.status).toBe('READY');
      expect(report.rollbackPlan).toEqual([
        {
          order: 1,
          target: 'migration:mig-001',
          action: 'DROP INDEX IF EXISTS notification_delivery_receipts_user_idx;',
        },
      ]);
      expect(report.auditDigest).toMatch(/^[a-f0-9]{64}$/);

      const history = service.getReadinessHistory(adminActor);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        decision: 'GO',
        blockingCount: 0,
        actorAddress: adminActor.walletAddress,
        auditDigest: report.auditDigest,
      });
    });

    it('emits non-blocking WARN when protocol is degraded but operational checks pass', async () => {
      mockStatusService.getPublicStatus.mockResolvedValueOnce({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        overallStatus: 'degraded',
        components: [{ name: 'cache', status: 'degraded', description: 'slow' }],
        incidents: [],
        maintenanceWindows: [],
      });

      const report = await service.evaluateReadinessGate({ forceRefresh: true }, adminActor);
      expect(report.decision).toBe('GO');
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0].id).toBe('protocol:operational-state');
    });
  });

  describe('failure paths', () => {
    it('blocks release (NO_GO) when a migration lacks a passing dry-run', async () => {
      migrationSafety.register({
        id: 'mig-002',
        description: 'Unverified migration',
        rollback: 'DELETE FROM migration_temp_table;',
        dryRun: async () => [],
        apply: async () => ({}),
        postChecks: [{ name: 'row-check', check: async () => null }],
      });

      const report = await service.evaluateReadinessGate(
        { forceRefresh: true, releaseMigrationIds: ['mig-001', 'mig-002'] },
        adminActor,
      );

      expect(report.decision).toBe('NO_GO');
      expect(report.blockingFailures.some((f) => f.id === 'migrations:readiness')).toBe(true);
      expect(report.migrationReadiness?.blockers).toEqual(['mig-002']);
    });

    it('blocks release (NO_GO) when protocol is paused or coupon-engine has an active migration window', async () => {
      mockStatusService.getPublicStatus.mockResolvedValueOnce({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        overallStatus: 'paused',
        components: [],
        incidents: [],
        maintenanceWindows: [],
      });
      mockContractService.simulateCall.mockImplementation(async ({ contractAddress, method }) => {
        if (contractAddress === MOCK_ADDR.COUPON && method === 'get_migration_window') {
          return nativeToScVal({ is_active: true });
        }
        return nativeToScVal(SUPPORTED_CONTRACT_SCHEMA_VERSION, { type: 'u32' });
      });

      const report = await service.evaluateReadinessGate({ forceRefresh: true }, adminActor);

      expect(report.decision).toBe('NO_GO');
      expect(report.blockingFailures.map((f) => f.id)).toEqual(
        expect.arrayContaining(['contract:coupon-engine', 'protocol:operational-state']),
      );
    });

    it('rejects invalid retry bounds and expired or excessive bypass windows', async () => {
      await expect(
        service.evaluateReadinessGate({ maxRpcRetries: 99 }, adminActor),
      ).rejects.toThrow(BadRequestException);

      const past = new Date(Date.now() - 60_000).toISOString();
      expect(() =>
        service.setBypassAuthorized(adminActor, true, 'Emergency canary test reason', past),
      ).toThrow(BadRequestException);

      const tooFar = new Date(Date.now() + 100 * 3_600_000).toISOString();
      expect(() =>
        service.setBypassAuthorized(adminActor, true, 'Emergency canary test reason', tooFar),
      ).toThrow(BadRequestException);
    });
  });

  describe('retry paths', () => {
    it('retries transient Soroban RPC failures and returns GO when RPC recovers', async () => {
      let bondCalls = 0;
      mockContractService.simulateCall.mockImplementation(async ({ contractAddress, method }) => {
        if (contractAddress === MOCK_ADDR.BOND && method === 'schema_version') {
          bondCalls++;
          if (bondCalls < 3) {
            throw new Error('ECONNRESET: Soroban RPC socket hang up');
          }
        }
        if (method === 'get_migration_window') {
          return nativeToScVal({ is_active: false });
        }
        return nativeToScVal(SUPPORTED_CONTRACT_SCHEMA_VERSION, { type: 'u32' });
      });

      const report = await service.evaluateReadinessGate(
        { forceRefresh: true, maxRpcRetries: 2, retryDelayMs: 0 },
        adminActor,
      );

      expect(report.decision).toBe('GO');
      const bondCheck = report.checks.find((c) => c.id === 'contract:bond-issuer');
      expect(bondCheck?.status).toBe('PASS');
      expect(bondCheck?.attempts).toBe(3);
    });

    it('does not waste retries on deterministic schema mismatches and supports bypass + rollback', async () => {
      let bondCalls = 0;
      mockContractService.simulateCall.mockImplementation(async ({ contractAddress, method }) => {
        if (contractAddress === MOCK_ADDR.BOND && method === 'schema_version') {
          bondCalls++;
          return nativeToScVal(2, { type: 'u32' }); // incompatible schema v2
        }
        if (method === 'get_migration_window') {
          return nativeToScVal({ is_active: false });
        }
        return nativeToScVal(SUPPORTED_CONTRACT_SCHEMA_VERSION, { type: 'u32' });
      });

      const blocked = await service.evaluateReadinessGate(
        { forceRefresh: true, maxRpcRetries: 3 },
        adminActor,
      );
      expect(blocked.decision).toBe('NO_GO');
      expect(bondCalls).toBe(1);
      expect(blocked.rollbackPlan.some((s) => s.target === 'contract')).toBe(true);

      // Authorized bypass transitions NO_GO -> GO_WITH_BYPASS
      const validExpiry = new Date(Date.now() + 2 * 3_600_000).toISOString();
      service.setBypassAuthorized(
        adminActor,
        true,
        'Controlled canary rollout for schema v2 contract',
        validExpiry,
      );
      const bypassed = await service.evaluateReadinessGate({ forceRefresh: true }, adminActor);
      expect(bypassed.decision).toBe('GO_WITH_BYPASS');
      expect(bypassed.gateStatus).toBe(ReleaseGateStatus.BYPASSED);

      // Revoking bypass restores NO_GO
      service.setBypassAuthorized(adminActor, false, '', undefined);
      const restored = await service.evaluateReadinessGate({ forceRefresh: true }, adminActor);
      expect(restored.decision).toBe('NO_GO');
    });

    it('never retries deterministic ContractException errors from Soroban simulation', async () => {
      let dexCalls = 0;
      mockContractService.simulateCall.mockImplementation(async ({ contractAddress, method }) => {
        if (contractAddress === MOCK_ADDR.DEX && method === 'schema_version') {
          dexCalls++;
          throw new ContractException(
            StableErrorCode.UNKNOWN_CONTRACT_ERROR,
            'Contract trap: timeout budget exceeded',
            MOCK_ADDR.DEX,
            'schema_version',
          );
        }
        if (method === 'get_migration_window') {
          return nativeToScVal({ is_active: false });
        }
        return nativeToScVal(SUPPORTED_CONTRACT_SCHEMA_VERSION, { type: 'u32' });
      });

      const report = await service.evaluateReadinessGate(
        { forceRefresh: true, maxRpcRetries: 3 },
        adminActor,
      );
      expect(report.decision).toBe('NO_GO');
      expect(dexCalls).toBe(1);
    });
  });

  describe('authorization paths', () => {
    it('enforces release-gate authorization at the service boundary', async () => {
      expect(canManageReleaseGate(adminActor)).toBe(true);
      expect(canManageReleaseGate(investorActor)).toBe(false);
      expect(canManageReleaseGate(undefined)).toBe(false);

      await expect(
        service.evaluateReadinessGate({ requireAuth: true }, investorActor),
      ).rejects.toThrow(ForbiddenException);
      expect(mockContractService.simulateCall).not.toHaveBeenCalled();

      expect(() =>
        service.setBypassAuthorized(investorActor, true, 'Unauthorized bypass attempt'),
      ).toThrow(ForbiddenException);

      expect(() => service.getReadinessHistory(investorActor)).toThrow(ForbiddenException);
    });

    it('guards StatusController readiness endpoints with JwtAuthGuard, PermissionsGuard, and MANAGE_INCIDENTS', () => {
      for (const method of [
        'getReleaseReadinessGate',
        'evaluateReleaseReadinessGate',
        'getReleaseReadinessHistory',
      ] as const) {
        const guards = Reflect.getMetadata('__guards__', StatusController.prototype[method]);
        const perms = Reflect.getMetadata(PERMISSIONS_KEY, StatusController.prototype[method]);
        expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, PermissionsGuard]));
        expect(perms).toEqual([Permission.MANAGE_INCIDENTS]);
      }
    });
  });
});
