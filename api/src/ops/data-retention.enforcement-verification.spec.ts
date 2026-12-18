import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DataRetentionService,
  DataType,
  RETENTION_DAYS,
} from './data-retention.service';
import { OpsController } from './ops.controller';
import { OracleIncidentRepository } from '../oracle/oracle-incident.repository';
import { RECORDS_FILE } from '../common/services/kyc-store.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('Retention enforcement verification (#719)', () => {
  let dataDir: string;
  let incidents: { findMany: jest.Mock };
  let service: DataRetentionService;

  const adminActor = { id: 'GADMIN', isAdmin: true };
  const auditorActor = { id: 'GAUDITOR', roles: ['AUDITOR'] };
  const maintainerActor = { id: 'GMAINT', roles: ['maintainer'] };
  const investorActor = { id: 'GINVESTOR', roles: ['investor'] };

  const page = (data: Array<{ id: string; subjectId: string }>, nextCursor?: string) => ({
    data,
    meta: { nextCursor },
  });

  async function seedFile(type: DataType, name: string, ageDays: number): Promise<string> {
    const target = path.join(dataDir, type, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, `record:${type}:${name}`);
    const mtime = new Date(Date.now() - ageDays * DAY_MS);
    await fs.utimes(target, mtime, mtime);
    return target;
  }

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'retention-verify-'));
    process.env.DATA_DIR = dataDir;
    incidents = { findMany: jest.fn().mockResolvedValue(page([])) };
    service = new DataRetentionService(incidents as unknown as OracleIncidentRepository);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn((service as any).logger, level).mockImplementation(() => undefined);
    }
  });

  afterEach(async () => {
    delete process.env.DATA_DIR;
    jest.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  describe('normal paths', () => {
    it('reports VERIFIED when all buckets satisfy retention and protected records remain intact', async () => {
      await seedFile(DataType.TELEMETRY, 'recent.jsonl', 5);
      await seedFile(DataType.EXPORT, 'fresh.csv', 2);
      await seedFile(DataType.AUDIT, RECORDS_FILE, RETENTION_DAYS[DataType.AUDIT] + 400);
      await seedFile(DataType.EVIDENCE, 'case-inc-77.pdf', RETENTION_DAYS[DataType.EVIDENCE] + 100);
      incidents.findMany.mockResolvedValue(page([{ id: 'inc-77', subjectId: 'GPROJECT77' }]));

      const report = await service.verifyRetentionEnforcement(adminActor, {
        requireProtectedRecords: true,
      });

      expect(report.status).toBe('VERIFIED');
      expect(report.holdStoreDegraded).toBe(false);
      expect(report.findings).toEqual([]);
      expect(report.summary.totalFilesChecked).toBe(4);
      expect(report.summary.heldProtectedCount).toBe(2);
      expect(report.summary.expiredUnpurgedCount).toBe(0);
      expect(report.verificationDigest).toMatch(/^[a-f0-9]{64}$/);
    });

    it('produces deterministic verificationDigest across repeated reads of unchanged state', async () => {
      await seedFile(DataType.TELEMETRY, 'ok.jsonl', 1);
      const fixedNow = Date.now();

      const first = await service.verifyRetentionEnforcement(auditorActor, { now: fixedNow });
      const second = await service.verifyRetentionEnforcement(auditorActor, { now: fixedNow });

      expect(first.verificationDigest).toBe(second.verificationDigest);
      expect(first.findings).toEqual(second.findings);
    });

    it('reconciles preview -> enforce -> verify end-to-end via runVerifiedCleanup', async () => {
      await seedFile(DataType.TELEMETRY, 'expired-trace.jsonl', RETENTION_DAYS[DataType.TELEMETRY] + 5);
      await seedFile(DataType.EXPORT, 'expired-export.csv', RETENTION_DAYS[DataType.EXPORT] + 2);
      await seedFile(DataType.AUDIT, RECORDS_FILE, RETENTION_DAYS[DataType.AUDIT] + 50);
      await seedFile(DataType.AUDIT, 'kyc-audit.log.jsonl', RETENTION_DAYS[DataType.AUDIT] + 10);
      await seedFile(DataType.EVIDENCE, 'held-inc-99.pdf', RETENTION_DAYS[DataType.EVIDENCE] + 30);
      incidents.findMany.mockResolvedValue(page([{ id: 'inc-99', subjectId: 'GWALLET99' }]));

      const result = await service.runVerifiedCleanup(maintainerActor, {
        requireProtectedRecords: true,
      });

      expect(result.planBefore.entries.filter((e) => e.action === 'delete')).toHaveLength(3);
      expect(result.runReport[DataType.TELEMETRY].deleted).toBe(1);
      expect(result.runReport[DataType.EXPORT].deleted).toBe(1);
      expect(result.runReport[DataType.AUDIT].deleted).toBe(1);
      expect(result.runReport[DataType.AUDIT].held).toBe(1);
      expect(result.runReport[DataType.EVIDENCE].held).toBe(1);
      expect(result.verification.status).toBe('VERIFIED');
      expect(result.verification.findings).toEqual([]);
    });
  });

  describe('failure paths', () => {
    it('detects DRIFT_DETECTED when expired unprotected files remain on disk', async () => {
      await seedFile(DataType.TELEMETRY, 'stale-log.jsonl', RETENTION_DAYS[DataType.TELEMETRY] + 12);

      const report = await service.verifyRetentionEnforcement(adminActor);

      expect(report.status).toBe('DRIFT_DETECTED');
      expect(report.retryable).toBe(true);
      expect(report.summary.expiredUnpurgedCount).toBe(1);
      expect(report.findings).toEqual([
        expect.objectContaining({
          type: DataType.TELEMETRY,
          file: 'stale-log.jsonl',
          kind: 'EXPIRED_UNPURGED',
        }),
      ]);
    });

    it('fails closed with DEGRADED_HOLD_STORE when incident store is unreachable', async () => {
      await seedFile(DataType.EVIDENCE, 'old-evidence.pdf', RETENTION_DAYS[DataType.EVIDENCE] + 10);
      incidents.findMany.mockRejectedValue(new Error('incident database down'));

      const report = await service.verifyRetentionEnforcement(adminActor);

      expect(report.status).toBe('DEGRADED_HOLD_STORE');
      expect(report.holdStoreDegraded).toBe(true);
      expect(report.retryable).toBe(true);
      expect(report.buckets[DataType.EVIDENCE].heldProtected).toBe(1);
      expect(report.buckets[DataType.EVIDENCE].expiredUnpurged).toBe(0);
    });

    it('reports FAILED with PLAN_ENFORCEMENT_MISMATCH when unlink fails to delete a planned file', async () => {
      await seedFile(DataType.EXPORT, 'locked-export.csv', RETENTION_DAYS[DataType.EXPORT] + 5);
      const unlinkSpy = jest
        .spyOn((service as any).fileFs, 'unlink')
        .mockRejectedValueOnce(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));

      const result = await service.runVerifiedCleanup(adminActor);

      expect(unlinkSpy).toHaveBeenCalledTimes(1);
      expect(result.runReport[DataType.EXPORT].errors).toBe(1);
      expect(result.verification.status).toBe('FAILED');
      expect(result.verification.retryable).toBe(true);
      expect(result.verification.summary.planMismatchCount).toBe(1);
      expect(result.verification.findings[0].kind).toBe('PLAN_ENFORCEMENT_MISMATCH');
    });

    it('reports FAILED (non-retryable) when a protected live store record is missing', async () => {
      const report = await service.verifyRetentionEnforcement(adminActor, {
        requireProtectedRecords: true,
      });

      expect(report.status).toBe('FAILED');
      expect(report.retryable).toBe(false);
      expect(report.summary.missingProtectedCount).toBe(1);
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          type: DataType.AUDIT,
          file: RECORDS_FILE,
          kind: 'MISSING_PROTECTED_RECORD',
        }),
      );
    });

    it('rejects invalid retry configuration with BadRequestException', async () => {
      await expect(
        service.verifyRetentionEnforcement(adminActor, { maxHoldLoadAttempts: 0 }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.verifyRetentionEnforcement(adminActor, { maxHoldLoadAttempts: 10 }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.verifyRetentionEnforcement(adminActor, { retryDelayMs: -1 }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('retry paths', () => {
    it('recovers when incident store fails transiently and succeeds on retry', async () => {
      await seedFile(DataType.EVIDENCE, 'case-inc-5.pdf', RETENTION_DAYS[DataType.EVIDENCE] + 15);
      incidents.findMany
        .mockRejectedValueOnce(new Error('transient timeout'))
        .mockResolvedValue(page([{ id: 'inc-5', subjectId: 'GPROJ5' }]));

      const report = await service.verifyRetentionEnforcement(adminActor, {
        maxHoldLoadAttempts: 3,
        retryDelayMs: 0,
      });

      expect(report.status).toBe('VERIFIED');
      expect(report.holdStoreDegraded).toBe(false);
      expect(report.holdLoadAttempts).toBe(2);
      expect(report.buckets[DataType.EVIDENCE].heldProtected).toBe(1);
    });

    it('recovers from a transient unlink failure on a subsequent verified cleanup run', async () => {
      await seedFile(DataType.TELEMETRY, 'flaky.jsonl', RETENTION_DAYS[DataType.TELEMETRY] + 4);
      const realUnlink = (service as any).fileFs.unlink.bind((service as any).fileFs);
      jest
        .spyOn((service as any).fileFs, 'unlink')
        .mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }))
        .mockImplementationOnce(realUnlink);

      const first = await service.runVerifiedCleanup(adminActor);
      expect(first.verification.status).toBe('FAILED');
      expect(first.verification.retryable).toBe(true);

      const second = await service.runVerifiedCleanup(adminActor);
      expect(second.verification.status).toBe('VERIFIED');
      expect(second.runReport[DataType.TELEMETRY].deleted).toBe(1);
      expect(second.verification.findings).toEqual([]);
    });
  });

  describe('authorization paths', () => {
    it('rejects unauthorized or anonymous actors before touching filesystem or incident store', async () => {
      await expect(service.verifyRetentionEnforcement(undefined)).rejects.toThrow(ForbiddenException);
      await expect(service.verifyRetentionEnforcement(investorActor)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.runVerifiedCleanup(investorActor)).rejects.toThrow(ForbiddenException);
      expect(incidents.findMany).not.toHaveBeenCalled();
    });

    it('guards OpsController retention endpoints with JwtAuthGuard and AdminGuard', () => {
      const verifyGuards = Reflect.getMetadata(
        '__guards__',
        OpsController.prototype.verifyRetentionEnforcement,
      );
      const runGuards = Reflect.getMetadata(
        '__guards__',
        OpsController.prototype.runVerifiedRetentionCleanup,
      );

      expect(verifyGuards).toEqual(expect.arrayContaining([JwtAuthGuard, AdminGuard]));
      expect(runGuards).toEqual(expect.arrayContaining([JwtAuthGuard, AdminGuard]));
    });
  });
});
