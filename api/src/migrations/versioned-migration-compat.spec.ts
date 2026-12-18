import * as fs from 'fs';
import * as path from 'path';
import {
  checkStorageMigrationCompatibility,
  StorageCompatInputs,
} from './storage-schema-compat';
import {
  RecordMigrationError,
  VersionedRecordMigrationService,
  type MigrationActor,
} from '../common/versioning/versioned-record-migration.service';
import { SchemaVersion, type VersionedRecord } from '../common/versioning/schema-versioning';

interface CompatFixtureCase extends StorageCompatInputs {
  category?: 'normal' | 'failure' | 'retry' | 'authorization';
  expectedOk: boolean;
  expectedViolations?: string[];
  expectedWarnings?: string[];
}

interface CompatFixtureFile {
  version: string;
  fixtures: Record<string, CompatFixtureCase>;
}

interface RecordCompatFixtureCase {
  category: 'normal' | 'rollback' | 'retry' | 'failure' | 'authorization';
  actor: MigrationActor;
  record: VersionedRecord<Record<string, unknown>>;
  targetVersion: SchemaVersion;
  expectedOk: boolean;
  expectedChanged?: boolean;
  expectedReplay?: boolean;
  expectedTransformsApplied?: number;
  expectedDataSubset?: Record<string, unknown>;
  expectedAbsentKeys?: string[];
  expectedPreservedMigratedAt?: number;
  expectedErrorCode?: string;
}

interface RecordCompatFixtureFile {
  version: string;
  description: string;
  fixtures: Record<string, RecordCompatFixtureCase>;
}

describe('Versioned migration notes and compatibility fixtures (#527)', () => {
  const fixturePath = path.resolve(__dirname, '../../testdata/migrations/v1-v2-compat-fixtures.json');
  const loaded = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as CompatFixtureFile;

  it('normal path: additive and planned v1->v2 compatibility fixtures pass', () => {
    const additive = loaded.fixtures.compatible_additive;
    const additiveReport = checkStorageMigrationCompatibility(additive);
    expect(additiveReport.compatible).toBe(additive.expectedOk);
    expect(additiveReport.violations).toHaveLength(0);

    const planned = loaded.fixtures.breaking_valid_with_plan;
    const plannedReport = checkStorageMigrationCompatibility(planned);
    expect(plannedReport.compatible).toBe(planned.expectedOk);
    expect(plannedReport.violations).toHaveLength(0);
  });

  it('failure path: version skip without migration plan fails compatibility check', () => {
    const skip = loaded.fixtures.breaking_version_skip;
    const report = checkStorageMigrationCompatibility(skip);
    expect(report.compatible).toBe(false);
    expect(report.violations.some((v) => v.code === 'VERSION_SKIP')).toBe(true);
  });

  it('authorization path: migration step missing governanceGated=true is rejected', () => {
    const unauthorized = loaded.fixtures.breaking_missing_governance_gate;
    const report = checkStorageMigrationCompatibility(unauthorized);
    expect(report.compatible).toBe(false);
    expect(report.violations.length).toBeGreaterThan(0);
  });

  it('retry path: re-running compatibility check is deterministic and idempotent', () => {
    const planned = loaded.fixtures.breaking_valid_with_plan;
    const first = checkStorageMigrationCompatibility(planned);
    const second = checkStorageMigrationCompatibility(planned);
    expect(first).toEqual(second);
  });
});

describe('Schema migration compatibility fixture suite (#700)', () => {
  const storageFixturePath = path.resolve(__dirname, '../../testdata/migrations/v1-v2-compat-fixtures.json');
  const storageSuite = JSON.parse(fs.readFileSync(storageFixturePath, 'utf8')) as CompatFixtureFile;

  const recordFixturePath = path.resolve(__dirname, '../../testdata/migrations/versioned-records-compat-fixtures.json');
  const recordSuite = JSON.parse(fs.readFileSync(recordFixturePath, 'utf8')) as RecordCompatFixtureFile;

  describe('Soroban storage schema v1->v2 fixtures', () => {
    const entries = Object.entries(storageSuite.fixtures);

    it.each(entries)('evaluates fixture "%s" with exact expected violations and deterministic retry', (_name, fx) => {
      const first = checkStorageMigrationCompatibility(fx);
      const second = checkStorageMigrationCompatibility(fx);

      expect(first.compatible).toBe(fx.expectedOk);
      expect(second).toEqual(first);

      if (fx.expectedViolations) {
        expect(first.violations.map((v) => v.code).sort()).toEqual([...fx.expectedViolations].sort());
      }
      if (fx.expectedWarnings) {
        expect(first.warnings.map((w) => w.code).sort()).toEqual([...fx.expectedWarnings].sort());
      }
    });

    it('covers all four required path categories (normal, failure, retry, authorization)', () => {
      const categories = new Set(Object.values(storageSuite.fixtures).map((f) => f.category).filter(Boolean));
      expect([...categories].sort()).toEqual(['authorization', 'failure', 'normal', 'retry']);
    });
  });

  describe('Versioned record migration fixtures (v1.0.0..v2.0.0)', () => {
    const entries = Object.entries(recordSuite.fixtures);

    it.each(entries)('executes record fixture "%s" accurately and preserves input immutability', (_name, fx) => {
      const fixedClock = 1_750_000_000_000;
      const service = new VersionedRecordMigrationService(() => fixedClock);
      const inputSnapshot = JSON.stringify(fx.record);

      if (!fx.expectedOk) {
        let caught: unknown;
        try {
          service.migrate({ record: fx.record, targetVersion: fx.targetVersion }, fx.actor);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(RecordMigrationError);
        expect((caught as RecordMigrationError).code).toBe(fx.expectedErrorCode);
        // Failure and authorization paths must never mutate input records.
        expect(JSON.stringify(fx.record)).toBe(inputSnapshot);
        return;
      }

      const result = service.migrate({ record: fx.record, targetVersion: fx.targetVersion }, fx.actor);
      expect(result.changed).toBe(fx.expectedChanged);
      expect(result.replay).toBe(fx.expectedReplay);
      expect(result.transformsApplied).toBe(fx.expectedTransformsApplied);
      expect(result.toVersion).toBe(fx.targetVersion);
      expect(result.record.metadata.version).toBe(fx.targetVersion);

      if (fx.expectedDataSubset) {
        expect(result.record.data).toMatchObject(fx.expectedDataSubset);
      }
      if (fx.expectedAbsentKeys) {
        for (const absent of fx.expectedAbsentKeys) {
          expect(result.record.data).not.toHaveProperty(absent);
        }
      }
      if (fx.expectedPreservedMigratedAt !== undefined) {
        expect(result.record.metadata.migratedAt).toBe(fx.expectedPreservedMigratedAt);
      }

      // Retry path: re-applying the migration on the migrated record is a byte-identical no-op.
      const replay = service.migrate({ record: result.record, targetVersion: fx.targetVersion }, fx.actor);
      expect(replay.replay).toBe(true);
      expect(replay.changed).toBe(false);
      expect(replay.transformsApplied).toBe(0);
      expect(replay.record).toBe(result.record);
      // Original fixture record stays untouched.
      expect(JSON.stringify(fx.record)).toBe(inputSnapshot);
    });

    it('round-trips v1.0.0 -> v2.0.0 -> v1.0.0 rollback cleanly for core fields', () => {
      const service = new VersionedRecordMigrationService(() => 1_750_000_000_000);
      const upgradeFx = recordSuite.fixtures.upgrade_v1_0_0_to_v2_0_0;
      const upgraded = service.migrate({ record: upgradeFx.record, targetVersion: SchemaVersion.V2_0_0 }, upgradeFx.actor);
      const rolledBack = service.migrate({ record: upgraded.record, targetVersion: SchemaVersion.V1_0_0 }, upgradeFx.actor);

      expect(rolledBack.record.metadata.version).toBe(SchemaVersion.V1_0_0);
      expect(rolledBack.record.metadata.migratedFrom).toBe(SchemaVersion.V2_0_0);
      expect(rolledBack.record.data).toMatchObject({
        id: 'bond-v100',
        faceValue: '1000000',
        projectId: 'proj-amazon-01',
      });
    });
  });
});
