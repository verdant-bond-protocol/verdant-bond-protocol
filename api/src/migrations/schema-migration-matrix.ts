import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import {
  StorageCompatInputs,
  StorageCompatReport,
  ViolationCode,
  checkStorageMigrationCompatibility,
  findRepoRoot,
} from './storage-schema-compat';

/**
 * Schema migration compatibility matrix and fixtures (#651).
 *
 * Evaluates a curated matrix of version-transition fixtures (normal, failure,
 * retry, and authorization paths) against `checkStorageMigrationCompatibility`
 * to verify both schema compatibility rules and fixture-level expectations.
 */

export const MatrixCategorySchema = z.enum(['normal', 'failure', 'retry', 'authorization']);
export type MatrixCategory = z.infer<typeof MatrixCategorySchema>;

export const MatrixEntrySchema = z.object({
  id: z.string().min(1),
  category: MatrixCategorySchema,
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive(),
  transition: z.string().min(1),
  description: z.string().min(1),
  fixtureFile: z.string().min(1),
  expectedCompatible: z.boolean(),
  expectedViolationCodes: z.array(z.string().min(1)),
  retrySafe: z.boolean(),
  requiresGovernanceAuth: z.boolean(),
  rollbackStrategy: z.string().min(1),
});

export const MatrixManifestSchema = z.object({
  schemaVersion: z.literal(1),
  description: z.string().min(1),
  entries: z.array(MatrixEntrySchema).min(1),
});

export type SchemaMigrationMatrixEntry = z.infer<typeof MatrixEntrySchema>;
export type SchemaMigrationMatrixManifest = z.infer<typeof MatrixManifestSchema>;

export interface LoadedMatrixCase {
  entry: SchemaMigrationMatrixEntry;
  inputs: StorageCompatInputs;
}

export interface MatrixEvaluationFilter {
  category?: MatrixCategory;
  fromVersion?: number;
  toVersion?: number;
}

export interface MatrixTransitionResult {
  id: string;
  category: MatrixCategory;
  fromVersion: number;
  toVersion: number;
  transition: string;
  description: string;
  expectedCompatible: boolean;
  actualCompatible: boolean;
  expectedViolationCodes: string[];
  actualViolationCodes: ViolationCode[];
  retrySafe: boolean;
  requiresGovernanceAuth: boolean;
  rollbackStrategy: string;
  matchedExpectations: boolean;
  mismatches: string[];
  report: StorageCompatReport;
}

export interface SchemaMigrationMatrixReport {
  schemaVersion: number;
  passed: boolean;
  total: number;
  passedCount: number;
  failedCount: number;
  byCategory: Record<MatrixCategory, { total: number; passed: number; failed: number }>;
  results: MatrixTransitionResult[];
}

export function findMatrixFixturesDir(repoRoot = findRepoRoot()): string {
  const dir = path.join(repoRoot, 'api', 'testdata', 'schema-migration-matrix');
  if (!fs.existsSync(dir)) {
    throw new Error(`schema migration matrix fixtures directory not found: ${dir}`);
  }
  return dir;
}

export function loadSchemaMigrationMatrix(
  fixturesDir = findMatrixFixturesDir(),
): { manifest: SchemaMigrationMatrixManifest; cases: LoadedMatrixCase[] } {
  const manifestPath = path.join(fixturesDir, 'matrix-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`schema migration matrix manifest not found: ${manifestPath}`);
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `invalid JSON in matrix-manifest.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsedManifest = MatrixManifestSchema.safeParse(rawManifest);
  if (!parsedManifest.success) {
    throw new Error(`invalid matrix-manifest.json schema: ${parsedManifest.error.message}`);
  }

  const manifest = parsedManifest.data;
  const seenIds = new Set<string>();
  const cases: LoadedMatrixCase[] = [];

  for (const entry of manifest.entries) {
    if (seenIds.has(entry.id)) {
      throw new Error(`duplicate matrix entry id: ${entry.id}`);
    }
    seenIds.add(entry.id);

    const fixturePath = path.join(fixturesDir, entry.fixtureFile);
    if (!fs.existsSync(fixturePath)) {
      throw new Error(`missing fixture file for entry "${entry.id}": ${fixturePath}`);
    }

    let inputs: StorageCompatInputs;
    try {
      inputs = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as StorageCompatInputs;
    } catch (error) {
      throw new Error(
        `invalid JSON in fixture "${entry.fixtureFile}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    cases.push({ entry, inputs });
  }

  return { manifest, cases };
}

export function evaluateSchemaMigrationMatrix(
  cases: readonly LoadedMatrixCase[],
  filter?: MatrixEvaluationFilter,
  schemaVersion = 1,
): SchemaMigrationMatrixReport {
  const filtered = cases.filter(({ entry }) => {
    if (filter?.category && entry.category !== filter.category) return false;
    if (filter?.fromVersion !== undefined && entry.fromVersion !== filter.fromVersion) return false;
    if (filter?.toVersion !== undefined && entry.toVersion !== filter.toVersion) return false;
    return true;
  });

  const byCategory: Record<MatrixCategory, { total: number; passed: number; failed: number }> = {
    normal: { total: 0, passed: 0, failed: 0 },
    failure: { total: 0, passed: 0, failed: 0 },
    retry: { total: 0, passed: 0, failed: 0 },
    authorization: { total: 0, passed: 0, failed: 0 },
  };

  const results: MatrixTransitionResult[] = filtered.map(({ entry, inputs }) => {
    const report = checkStorageMigrationCompatibility(inputs);
    const actualViolationCodes = report.violations.map((v) => v.code as ViolationCode);
    const mismatches: string[] = [];

    if (report.compatible !== entry.expectedCompatible) {
      mismatches.push(
        `expected compatible=${entry.expectedCompatible}, got compatible=${report.compatible}`,
      );
    }

    for (const expectedCode of entry.expectedViolationCodes) {
      if (!actualViolationCodes.includes(expectedCode as ViolationCode)) {
        mismatches.push(`missing expected violation code "${expectedCode}"`);
      }
    }

    const matchedExpectations = mismatches.length === 0;
    const bucket = byCategory[entry.category];
    bucket.total += 1;
    if (matchedExpectations) bucket.passed += 1;
    else bucket.failed += 1;

    return {
      id: entry.id,
      category: entry.category,
      fromVersion: entry.fromVersion,
      toVersion: entry.toVersion,
      transition: entry.transition,
      description: entry.description,
      expectedCompatible: entry.expectedCompatible,
      actualCompatible: report.compatible,
      expectedViolationCodes: [...entry.expectedViolationCodes],
      actualViolationCodes,
      retrySafe: entry.retrySafe,
      requiresGovernanceAuth: entry.requiresGovernanceAuth,
      rollbackStrategy: entry.rollbackStrategy,
      matchedExpectations,
      mismatches,
      report,
    };
  });

  const passedCount = results.filter((r) => r.matchedExpectations).length;
  const failedCount = results.length - passedCount;

  return {
    schemaVersion,
    passed: failedCount === 0,
    total: results.length,
    passedCount,
    failedCount,
    byCategory,
    results,
  };
}
