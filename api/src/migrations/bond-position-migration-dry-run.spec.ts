import { GUARDS_METADATA } from '@nestjs/common/constants';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { MigrationSafetyController } from './migration-safety.controller';
import { MigrationSafetyService } from './migration-safety.service';
import * as dryRunModule from './bond-position-migration-dry-run';
import {
  LiveBondPosition,
  loadLiveBondPositionFixtures,
  runBondPositionMigrationDryRun,
} from './bond-position-migration-dry-run';

describe('Storage migration dry-run for live bond positions (#776)', () => {
  describe('normal path', () => {
    it('evaluates checked-in live bond positions and preserves all financial invariants', () => {
      const positions = loadLiveBondPositionFixtures();
      expect(positions.length).toBeGreaterThanOrEqual(3);

      const snapshotBefore = JSON.stringify(positions);
      const report = runBondPositionMigrationDryRun(positions);

      expect(report.dryRunOnly).toBe(true);
      expect(report.ok).toBe(true);
      expect(report.targetVersion).toBe(2);
      expect(report.violations).toEqual([]);
      expect(report.totalBondsEvaluated).toBe(positions.length);
      expect(report.aggregateOutstanding + report.aggregateRedemptionPool).toBe(
        report.aggregateSubscribed,
      );
      expect(report.bonds.every((b) => b.preInvariantHolds && b.postInvariantHolds && b.ok)).toBe(
        true,
      );
      // Dry-run must not mutate input positions
      expect(JSON.stringify(positions)).toBe(snapshotBefore);
    });
  });

  describe('failure paths', () => {
    it('detects holder sum mismatch and principal conservation violations', () => {
      const positions = loadLiveBondPositionFixtures();
      const corrupted: LiveBondPosition[] = [
        {
          ...positions[0],
          outstanding_balance: positions[0].outstanding_balance + 1,
        },
      ];

      const report = runBondPositionMigrationDryRun(corrupted);
      expect(report.ok).toBe(false);
      const codes = report.violations.map((v) => v.code);
      expect(codes).toContain('HOLDER_SUM_MISMATCH');
      expect(codes).toContain('PRINCIPAL_CONSERVATION_MISMATCH');
      expect(report.rollbackNotes).toContain('Dry-run mutates no state');
    });

    it('detects duplicate holder keys, negative balances, and malformed XDR hex', () => {
      const positions = loadLiveBondPositionFixtures();
      const first = positions[0];
      const corrupted: LiveBondPosition[] = [
        {
          ...first,
          config_xdr_hex: 'not-valid-hex!',
          holders: [
            first.holders[0],
            { ...first.holders[0], balance: -10 },
          ],
        },
      ];

      const report = runBondPositionMigrationDryRun(corrupted);
      expect(report.ok).toBe(false);
      const codes = report.violations.map((v) => v.code);
      expect(codes).toContain('INVALID_XDR_HEX');
      expect(codes).toContain('DUPLICATE_HOLDER_KEY');
      expect(codes).toContain('NEGATIVE_VALUE');
    });

    it('rejects version skips, regressions, and empty position sets', () => {
      const positions = loadLiveBondPositionFixtures();

      const skipReport = runBondPositionMigrationDryRun(positions, { targetVersion: 3 });
      expect(skipReport.ok).toBe(false);
      expect(skipReport.violations.some((v) => v.code === 'VERSION_SKIP')).toBe(true);

      const regressReport = runBondPositionMigrationDryRun(positions, { targetVersion: 1 });
      expect(regressReport.ok).toBe(false);
      expect(regressReport.violations.some((v) => v.code === 'VERSION_REGRESSION')).toBe(true);

      const emptyReport = runBondPositionMigrationDryRun([]);
      expect(emptyReport.ok).toBe(false);
      expect(emptyReport.violations[0].code).toBe('EMPTY_POSITIONS');
    });
  });

  describe('retry and resumability paths', () => {
    it('supports cursor-based batch resumption and deterministic idempotent re-runs', () => {
      const positions = loadLiveBondPositionFixtures();

      const batch1 = runBondPositionMigrationDryRun(positions, { batchSize: 2 });
      expect(batch1.ok).toBe(true);
      expect(batch1.totalBondsEvaluated).toBe(2);
      expect(batch1.hasMore).toBe(true);
      expect(batch1.nextCursorBondId).toBe(2);

      // Simulate retry of batch 1 (must be identical and side-effect-free)
      const batch1Retry = runBondPositionMigrationDryRun(positions, { batchSize: 2 });
      expect(batch1Retry).toEqual(batch1);

      // Resume from persisted cursor
      const batch2 = runBondPositionMigrationDryRun(positions, {
        batchSize: 2,
        resumeAfterBondId: batch1.nextCursorBondId!,
      });
      expect(batch2.ok).toBe(true);
      expect(batch2.totalBondsEvaluated).toBe(1);
      expect(batch2.hasMore).toBe(false);

      // Combined totals across resumed batches equal full run totals
      const full = runBondPositionMigrationDryRun(positions);
      expect(batch1.aggregateSubscribed + batch2.aggregateSubscribed).toBe(full.aggregateSubscribed);
      expect(batch1.aggregateOutstanding + batch2.aggregateOutstanding).toBe(
        full.aggregateOutstanding,
      );
      expect(batch1.aggregateRedemptionPool + batch2.aggregateRedemptionPool).toBe(
        full.aggregateRedemptionPool,
      );
    });
  });

  describe('authorization paths', () => {
    it('flags missing governance approval or closed migration window', () => {
      const positions = loadLiveBondPositionFixtures();
      const report = runBondPositionMigrationDryRun(positions, {
        governanceApproved: false,
        migrationWindowOpen: false,
      });

      expect(report.ok).toBe(false);
      const codes = report.violations.map((v) => v.code);
      expect(codes).toContain('GOVERNANCE_APPROVAL_REQUIRED');
      expect(codes).toContain('MIGRATION_WINDOW_REQUIRED');
    });

    it('enforces JwtAuthGuard and AdminGuard on POST /api/v1/migrations/bond-positions/dry-run', async () => {
      const guards = Reflect.getMetadata(GUARDS_METADATA, MigrationSafetyController);
      expect(guards).toEqual([JwtAuthGuard, AdminGuard]);

      const controller = new MigrationSafetyController(new MigrationSafetyService());
      const report = await controller.bondPositionMigrationDryRun({});
      expect(report.ok).toBe(true);
      expect(report.dryRunOnly).toBe(true);

      await expect(controller.bondPositionMigrationDryRun({ targetVersion: 0 })).rejects.toThrow(
        BadRequestException,
      );
      await expect(controller.bondPositionMigrationDryRun({ batchSize: -1 })).rejects.toThrow(
        BadRequestException,
      );

      jest.spyOn(dryRunModule, 'loadLiveBondPositionFixtures').mockImplementation(() => {
        throw new Error('fixture missing');
      });
      await expect(controller.bondPositionMigrationDryRun({})).rejects.toThrow(
        ServiceUnavailableException,
      );
      jest.restoreAllMocks();
    });
  });
});
