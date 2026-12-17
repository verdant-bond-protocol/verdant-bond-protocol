import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { RecoveryController } from './recovery.controller';
import { RollbackVerificationService, RollbackVerificationInput } from './rollback-verification.service';

describe('RollbackVerificationService (Issue #312)', () => {
  let service: RollbackVerificationService;

  beforeEach(() => {
    service = new RollbackVerificationService();
  });

  it('1. Clean Rollback: returns CLEAN status when all state, jobs, and references are consistent', () => {
    const input: RollbackVerificationInput = {
      targetVersion: 'v1.4.0',
      bondRecords: [
        { id: 1, status: 'ACTIVE', totalIssued: BigInt('500000'), holderCount: 25 },
        { id: 2, status: 'MATURED', totalIssued: BigInt('1000000'), holderCount: 50 },
      ],
      jobRecords: [
        { id: 'job_1', type: 'COUPON_PAYOUT', status: 'COMPLETED', lastStepId: 'step_final', interruptedMs: 0 },
      ],
      externalRefRecords: [
        { id: 'ref_1', url: 'https://ipfs.io/ipfs/QmValid', verified: true },
      ],
    };

    const report = service.verifyRollback(input);

    expect(report.overallStatus).toBe('CLEAN');
    expect(report.isReadOnly).toBe(true);
    expect(report.recordsRequiringRepair).toHaveLength(0);
    expect(report.summaryText).toContain('completed cleanly');
    expect(report.checkedComponents).toContain('user_facing_state');
    expect(report.checkedComponents).toContain('background_jobs');
  });

  it('2. Partial Rollback: detects interrupted background jobs and unverified external references requiring repair', () => {
    const input: RollbackVerificationInput = {
      targetVersion: 'v1.4.0',
      bondRecords: [
        { id: 1, status: 'ACTIVE', totalIssued: BigInt('500000'), holderCount: 25 },
      ],
      jobRecords: [
        { id: 'job_stuck', type: 'BOND_ISSUANCE', status: 'INTERRUPTED', lastStepId: 'step_2_transfer', interruptedMs: 3600000 },
      ],
      externalRefRecords: [
        { id: 'ref_unverified', url: 'https://ipfs.io/ipfs/QmMissing', verified: false },
      ],
    };

    const report = service.verifyRollback(input);

    expect(report.overallStatus).toBe('PARTIAL_REPAIR_REQUIRED');
    expect(report.isReadOnly).toBe(true);
    expect(report.recordsRequiringRepair).toHaveLength(2);

    const jobRepair = report.recordsRequiringRepair.find((r) => r.component === 'background_jobs');
    expect(jobRepair).toBeDefined();
    expect(jobRepair?.issueType).toBe('INTERRUPTED_JOB');
    expect(jobRepair?.suggestedAction).toContain('RecoveryService.resume');

    const refRepair = report.recordsRequiringRepair.find((r) => r.component === 'external_references');
    expect(refRepair).toBeDefined();
    expect(refRepair?.issueType).toBe('UNVERIFIED_REFERENCE');
  });

  it('3. Failed Rollback / Critical Mismatch: detects corrupted bond state post-rollback', () => {
    const input: RollbackVerificationInput = {
      targetVersion: 'v1.4.0',
      bondRecords: [
        { id: 99, status: 'INVALID_STATE', totalIssued: BigInt('-100'), holderCount: 0 },
      ],
    };

    const report = service.verifyRollback(input);

    expect(report.overallStatus).toBe('CRITICAL_MISMATCH');
    expect(report.isReadOnly).toBe(true);
    expect(report.recordsRequiringRepair).toHaveLength(1);
    expect(report.recordsRequiringRepair[0].issueType).toBe('CORRUPTED_BOND_STATE');
    expect(report.recordsRequiringRepair[0].suggestedAction).toContain('reindex-holders');
  });

  describe('Soroban contract & deployment plan verification (#725)', () => {
    const wasmV1 = '1'.repeat(64);
    const wasmV2 = '2'.repeat(64);

    it('detects Soroban Wasm hash mismatch as CRITICAL_MISMATCH and expired/low TTL as repairable', () => {
      const report = service.verifyRollback({
        targetVersion: 'v1.4.0',
        contractStates: [
          {
            contractId: 'CBONDISSUER001',
            expectedWasmHash: wasmV1,
            actualWasmHash: wasmV2,
            ttlLedgersRemaining: 0,
          },
          {
            contractId: 'CCOUPONENGINE001',
            expectedWasmHash: wasmV1,
            actualWasmHash: wasmV1,
            ttlLedgersRemaining: 100,
            minSafeTtlLedgers: 17280,
          },
        ],
      });

      expect(report.overallStatus).toBe('CRITICAL_MISMATCH');
      expect(report.checkedComponents).toContain('soroban_contracts');
      expect(report.recordsRequiringRepair.map((r) => r.issueType)).toEqual(
        expect.arrayContaining(['WASM_HASH_MISMATCH', 'ARCHIVED_CONTRACT_STATE', 'TTL_ARCHIVAL_RISK']),
      );
    });

    it('validates integrated deployment step plans and flags unauthorized or broken plans', () => {
      const clean = service.verifyRollback({
        targetVersion: 'v1.4.0',
        authorizedOperators: ['GADMIN'],
        deploymentSteps: [
          { id: 'd1', version: 'v1.4.0', status: 'deployed', wasmHash: wasmV1 },
          {
            id: 'd2',
            version: 'v1.5.0',
            status: 'failed',
            rollbackTo: 'v1.4.0',
            rollbackWasmHash: wasmV1,
            authorizedBy: 'GADMIN',
          },
        ],
      });
      expect(clean.overallStatus).toBe('CLEAN');
      expect(clean.checkedComponents).toContain('deployment_plan');

      const broken = service.verifyRollback({
        targetVersion: 'v1.4.0',
        authorizedOperators: ['GADMIN'],
        deploymentSteps: [
          { id: 'd1', version: 'v1.4.0', status: 'deployed', wasmHash: wasmV1 },
          {
            id: 'd2',
            version: 'v1.5.0',
            status: 'failed',
            rollbackTo: 'v1.4.0',
            authorizedBy: 'GUNAUTHORIZED',
          },
        ],
      });
      expect(broken.overallStatus).toBe('CRITICAL_MISMATCH');
      expect(broken.recordsRequiringRepair[0].issueType).toBe('DEPLOYMENT_ROLLBACK_INVALID');
    });

    it('authorization & retry paths: enforces MAINTAINER/ADMIN role and replays verificationId idempotently', () => {
      const input: RollbackVerificationInput = {
        targetVersion: 'v1.4.0',
        verificationId: 'rbv-retry-1',
        bondRecords: [{ id: 1, status: 'ACTIVE', totalIssued: BigInt('1000'), holderCount: 5 }],
      };

      expect(() => service.verifyRollbackAuthorized(input, { role: 'INVESTOR' })).toThrow(
        ForbiddenException,
      );

      const first = service.verifyRollbackAuthorized(input, { role: 'MAINTAINER' });
      const retry = service.verifyRollbackAuthorized(input, { role: 'MAINTAINER' });

      expect(first.replayed).toBe(false);
      expect(retry.replayed).toBe(true);
      expect(retry.reportDigest).toBe(first.reportDigest);

      expect(() =>
        service.verifyRollbackAuthorized(
          { ...input, targetVersion: 'v1.3.0' },
          { role: 'MAINTAINER' },
        ),
      ).toThrow(ConflictException);
    });

    it('wires JwtAuthGuard + AdminGuard on RecoveryController.verifyDeploymentRollback and validates payload', () => {
      const guards = [
        ...(Reflect.getMetadata('__guards__', RecoveryController) ?? []),
        ...(Reflect.getMetadata('__guards__', RecoveryController.prototype.verifyDeploymentRollback) ?? []),
      ];
      expect(guards).toEqual([JwtAuthGuard, AdminGuard]);

      const controller = new RecoveryController({} as any, service);
      const report = controller.verifyDeploymentRollback(
        {
          targetVersion: 'v1.4.0',
          verificationId: 'ctrl-rbv-1',
          bondRecords: [{ id: 1, status: 'ACTIVE', totalIssued: '500000', holderCount: 10 }],
        },
        { user: { walletAddress: 'GADMIN' } } as any,
      );
      expect(report.overallStatus).toBe('CLEAN');
      expect(report.reportDigest).toMatch(/^[0-9a-f]{64}$/);

      expect(() =>
        controller.verifyDeploymentRollback(
          { targetVersion: '' },
          { user: { walletAddress: 'GADMIN' } } as any,
        ),
      ).toThrow(BadRequestException);

      expect(() =>
        controller.verifyDeploymentRollback(
          {
            targetVersion: 'v1.4.0',
            bondRecords: [{ id: 1, status: 'ACTIVE', totalIssued: 'not-a-bigint', holderCount: 1 }],
          },
          { user: { walletAddress: 'GADMIN' } } as any,
        ),
      ).toThrow(BadRequestException);
    });
  });
});
