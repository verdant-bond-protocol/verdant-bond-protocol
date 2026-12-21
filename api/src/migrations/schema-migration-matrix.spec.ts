import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { MigrationSafetyController } from './migration-safety.controller';
import { MigrationSafetyService } from './migration-safety.service';
import * as matrixModule from './schema-migration-matrix';
import {
  evaluateSchemaMigrationMatrix,
  findMatrixFixturesDir,
  loadSchemaMigrationMatrix,
} from './schema-migration-matrix';

describe('Schema migration compatibility matrix and fixtures (#651)', () => {
  describe('repository fixtures and manifest', () => {
    it('loads all checked-in fixtures and passes every compatibility expectation', () => {
      const { manifest, cases } = loadSchemaMigrationMatrix(findMatrixFixturesDir());
      expect(manifest.schemaVersion).toBe(1);
      expect(cases.length).toBeGreaterThanOrEqual(8);

      const report = evaluateSchemaMigrationMatrix(cases, undefined, manifest.schemaVersion);
      expect(report.passed).toBe(true);
      expect(report.failedCount).toBe(0);
      expect(report.passedCount).toBe(cases.length);

      // Verify all four required paths are covered
      expect(report.byCategory.normal.total).toBeGreaterThanOrEqual(2);
      expect(report.byCategory.failure.total).toBeGreaterThanOrEqual(4);
      expect(report.byCategory.retry.total).toBeGreaterThanOrEqual(1);
      expect(report.byCategory.authorization.total).toBeGreaterThanOrEqual(1);
    });

    it('covers normal paths: additive v1->v1 and planned breaking v1->v2', () => {
      const { cases } = loadSchemaMigrationMatrix();
      const report = evaluateSchemaMigrationMatrix(cases, { category: 'normal' });

      expect(report.passed).toBe(true);
      expect(report.results.every((r) => r.actualCompatible)).toBe(true);
      expect(report.results.map((r) => r.id)).toEqual(
        expect.arrayContaining(['v1-to-v1-additive', 'v1-to-v2-breaking-planned']),
      );
    });

    it('covers failure paths: unplanned breaking, version skip, regression, and in-flight retirement', () => {
      const { cases } = loadSchemaMigrationMatrix();
      const report = evaluateSchemaMigrationMatrix(cases, { category: 'failure' });

      expect(report.passed).toBe(true);
      expect(report.results.every((r) => !r.actualCompatible)).toBe(true);

      const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
      expect(byId['v1-to-v2-breaking-unplanned'].actualViolationCodes).toEqual(
        expect.arrayContaining(['BREAKING_CHANGE_WITHOUT_VERSION_BUMP', 'UNPLANNED_BREAKING_CHANGE']),
      );
      expect(byId['v1-to-v3-version-skip'].actualViolationCodes).toContain('VERSION_SKIP');
      expect(byId['v2-to-v1-version-regression'].actualViolationCodes).toContain('VERSION_REGRESSION');
      expect(byId['v1-to-v2-inflight-retired'].actualViolationCodes).toContain('IN_FLIGHT_STATE_RETIRED');
    });

    it('covers retry paths: detects non-idempotent/non-resumable steps and is deterministic on re-evaluation', () => {
      const { cases } = loadSchemaMigrationMatrix();
      const firstRun = evaluateSchemaMigrationMatrix(cases, { category: 'retry' });
      const secondRun = evaluateSchemaMigrationMatrix(cases, { category: 'retry' });

      expect(firstRun.passed).toBe(true);
      expect(firstRun).toEqual(secondRun);

      const retryCase = firstRun.results[0];
      expect(retryCase.retrySafe).toBe(false);
      expect(retryCase.actualCompatible).toBe(false);
      expect(retryCase.actualViolationCodes).toEqual(
        expect.arrayContaining(['NON_IDEMPOTENT_STEP', 'NON_RESUMABLE_STEP']),
      );
    });

    it('covers authorization paths: rejects steps without governance timelock gating', () => {
      const { cases } = loadSchemaMigrationMatrix();
      const report = evaluateSchemaMigrationMatrix(cases, { category: 'authorization' });

      expect(report.passed).toBe(true);
      const authCase = report.results[0];
      expect(authCase.requiresGovernanceAuth).toBe(true);
      expect(authCase.actualCompatible).toBe(false);
      expect(authCase.actualViolationCodes).toContain('UNGATED_STEP');
    });

    it('filters by fromVersion and toVersion accurately', () => {
      const { cases } = loadSchemaMigrationMatrix();
      const report = evaluateSchemaMigrationMatrix(cases, { fromVersion: 2, toVersion: 1 });

      expect(report.total).toBe(1);
      expect(report.results[0].id).toBe('v2-to-v1-version-regression');
    });
  });

  describe('edge cases and error handling', () => {
    it('flags expectation mismatches when a fixture does not match its manifest', () => {
      const { cases } = loadSchemaMigrationMatrix();
      const tampered = cases.map((c) =>
        c.entry.id === 'v1-to-v1-additive'
          ? { ...c, entry: { ...c.entry, expectedCompatible: false } }
          : c,
      );
      const report = evaluateSchemaMigrationMatrix(tampered);

      expect(report.passed).toBe(false);
      expect(report.failedCount).toBe(1);
      const failed = report.results.find((r) => r.id === 'v1-to-v1-additive');
      expect(failed?.matchedExpectations).toBe(false);
      expect(failed?.mismatches[0]).toContain('expected compatible=false');
    });

    it('fails loudly when manifest or referenced fixture file is missing', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-missing-'));
      try {
        expect(() => loadSchemaMigrationMatrix(tmpDir)).toThrow(/manifest not found/);

        fs.writeFileSync(
          path.join(tmpDir, 'matrix-manifest.json'),
          JSON.stringify({
            schemaVersion: 1,
            description: 'broken manifest',
            entries: [
              {
                id: 'missing-fixture',
                category: 'failure',
                fromVersion: 1,
                toVersion: 2,
                transition: 'broken',
                description: 'points to nonexistent file',
                fixtureFile: 'does-not-exist.json',
                expectedCompatible: false,
                expectedViolationCodes: [],
                retrySafe: false,
                requiresGovernanceAuth: true,
                rollbackStrategy: 'none',
              },
            ],
          }),
        );
        expect(() => loadSchemaMigrationMatrix(tmpDir)).toThrow(/missing fixture file/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('GET /api/v1/migrations/compatibility-matrix', () => {
    let controller: MigrationSafetyController;

    beforeEach(() => {
      controller = new MigrationSafetyController(new MigrationSafetyService());
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('is protected by JwtAuthGuard and AdminGuard at class level', () => {
      const guards = Reflect.getMetadata(GUARDS_METADATA, MigrationSafetyController);
      expect(guards).toEqual([JwtAuthGuard, AdminGuard]);
    });

    it('returns the full compatibility matrix report', async () => {
      const report = await controller.compatibilityMatrix();
      expect(report.passed).toBe(true);
      expect(report.total).toBeGreaterThanOrEqual(8);
    });

    it('rejects invalid category or version query parameters with 400', async () => {
      await expect(controller.compatibilityMatrix('invalid-cat')).rejects.toThrow(BadRequestException);
      await expect(controller.compatibilityMatrix(undefined, '0')).rejects.toThrow(BadRequestException);
      await expect(controller.compatibilityMatrix(undefined, undefined, 'abc')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('fails closed with 503 when fixtures cannot be loaded', async () => {
      jest.spyOn(matrixModule, 'loadSchemaMigrationMatrix').mockImplementation(() => {
        throw new Error('disk unreadable');
      });

      await expect(controller.compatibilityMatrix()).rejects.toThrow(ServiceUnavailableException);
    });
  });
});
