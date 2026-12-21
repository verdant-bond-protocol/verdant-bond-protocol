import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { MigrationSafetyService } from './migration-safety.service';
import { MigrationRunReport } from './migration.interface';
import { ReleaseReadinessReport } from './release-readiness';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import {
  StorageCompatReport,
  checkStorageMigrationCompatibility,
  loadStorageCompatInputs,
} from './storage-schema-compat';
import {
  MatrixCategory,
  MatrixCategorySchema,
  SchemaMigrationMatrixReport,
  evaluateSchemaMigrationMatrix,
  loadSchemaMigrationMatrix,
} from './schema-migration-matrix';
import {
  BondPositionMigrationDryRunReport,
  LiveBondPosition,
  loadLiveBondPositionFixtures,
  runBondPositionMigrationDryRun,
} from './bond-position-migration-dry-run';

/**
 * Migration safety API (issue #263).
 *
 * Everything here is admin-only: a migration dry-run enumerates record counts
 * and table shapes, and running one for real is by definition a
 * whole-database mutation.
 */
@Controller('api/v1/migrations')
@UseGuards(JwtAuthGuard, AdminGuard)
export class MigrationSafetyController {
  constructor(private readonly migrations: MigrationSafetyService) {}

  /** Preview affected records without writing anything. */
  @Post(':migrationId/dry-run')
  async dryRun(
    @Param('migrationId') migrationId: string,
    @Body() body: { context?: Record<string, any> },
  ): Promise<MigrationRunReport> {
    return this.migrations.run(migrationId, { dryRun: true, context: body?.context });
  }

  /** Apply, with the preview first and post-checks after. */
  @Post(':migrationId/apply')
  async apply(
    @Param('migrationId') migrationId: string,
    @Body() body: { context?: Record<string, any> },
  ): Promise<MigrationRunReport> {
    return this.migrations.run(migrationId, { dryRun: false, context: body?.context });
  }

  @Get('history')
  async history() {
    return this.migrations.getHistory();
  }

  @Get('registered')
  async registered(): Promise<{ ids: string[] }> {
    return { ids: this.migrations.getRegisteredIds() };
  }

  /**
   * Release go/no-go for migrations plus the rollback plan (#514). Read-only.
   * `ids` is a comma-separated list in apply order (default: all registered);
   * `maxDryRunAgeMinutes` overrides the 24h dry-run freshness window.
   */
  @Get('release-readiness')
  async releaseReadiness(
    @Query('ids') ids?: string,
    @Query('maxDryRunAgeMinutes') maxDryRunAgeMinutes?: string,
  ): Promise<ReleaseReadinessReport> {
    const releaseIds = ids
      ?.split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    let maxDryRunAgeMs: number | undefined;
    if (maxDryRunAgeMinutes !== undefined) {
      const minutes = Number(maxDryRunAgeMinutes);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new BadRequestException('maxDryRunAgeMinutes must be a positive number');
      }
      maxDryRunAgeMs = minutes * 60 * 1000;
    }
    return this.migrations.evaluateReleaseReadiness(releaseIds?.length ? releaseIds : undefined, { maxDryRunAgeMs });
  }

  /**
   * Compatibility of the candidate storage layout with the next schema
   * version (#392). Read-only. Fails closed: if the fixtures or plan cannot be
   * read, the answer is 503, never "compatible".
   */
  @Get('storage-schema/compatibility')
  async storageSchemaCompatibility(): Promise<StorageCompatReport> {
    let inputs;
    try {
      inputs = loadStorageCompatInputs();
    } catch (error) {
      throw new ServiceUnavailableException(
        `storage schema compatibility inputs unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return checkStorageMigrationCompatibility(inputs);
  }

  /**
   * Schema migration compatibility matrix and fixtures (#651). Read-only.
   * Evaluates checked-in transition fixtures across normal, failure, retry,
   * and authorization paths. Fails closed with 503 if fixtures cannot be read.
   */
  @Get('compatibility-matrix')
  async compatibilityMatrix(
    @Query('category') category?: string,
    @Query('fromVersion') fromVersion?: string,
    @Query('toVersion') toVersion?: string,
  ): Promise<SchemaMigrationMatrixReport> {
    let parsedCategory: MatrixCategory | undefined;
    if (category !== undefined && category.trim().length > 0) {
      const parsed = MatrixCategorySchema.safeParse(category.trim());
      if (!parsed.success) {
        throw new BadRequestException(
          'category must be one of: normal, failure, retry, authorization',
        );
      }
      parsedCategory = parsed.data;
    }

    const parseVersion = (raw: string | undefined, name: string): number | undefined => {
      if (raw === undefined || raw.trim().length === 0) return undefined;
      const num = Number(raw);
      if (!Number.isInteger(num) || num <= 0) {
        throw new BadRequestException(`${name} must be a positive integer`);
      }
      return num;
    };

    const parsedFrom = parseVersion(fromVersion, 'fromVersion');
    const parsedTo = parseVersion(toVersion, 'toVersion');

    let loaded;
    try {
      loaded = loadSchemaMigrationMatrix();
    } catch (error) {
      throw new ServiceUnavailableException(
        `schema migration matrix fixtures unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return evaluateSchemaMigrationMatrix(
      loaded.cases,
      {
        category: parsedCategory,
        fromVersion: parsedFrom,
        toVersion: parsedTo,
      },
      loaded.manifest.schemaVersion,
    );
  }

  /**
   * Storage migration dry-run for live bond positions (#776). Read-only.
   * Simulates upgrading live bond positions and verifies financial invariants
   * before and after the simulated rewrite without mutating state.
   */
  @Post('bond-positions/dry-run')
  async bondPositionMigrationDryRun(
    @Body()
    body?: {
      targetVersion?: number;
      batchSize?: number;
      resumeAfterBondId?: number;
      governanceApproved?: boolean;
      migrationWindowOpen?: boolean;
      positions?: LiveBondPosition[];
    },
  ): Promise<BondPositionMigrationDryRunReport> {
    if (
      body?.targetVersion !== undefined &&
      (!Number.isInteger(body.targetVersion) || body.targetVersion <= 0)
    ) {
      throw new BadRequestException('targetVersion must be a positive integer');
    }
    if (
      body?.batchSize !== undefined &&
      (!Number.isInteger(body.batchSize) || body.batchSize <= 0)
    ) {
      throw new BadRequestException('batchSize must be a positive integer');
    }
    if (
      body?.resumeAfterBondId !== undefined &&
      (!Number.isInteger(body.resumeAfterBondId) || body.resumeAfterBondId < 0)
    ) {
      throw new BadRequestException('resumeAfterBondId must be a non-negative integer');
    }

    let positions: LiveBondPosition[];
    if (body?.positions !== undefined) {
      positions = body.positions;
    } else {
      try {
        positions = loadLiveBondPositionFixtures();
      } catch (error) {
        throw new ServiceUnavailableException(
          `bond position fixtures unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return runBondPositionMigrationDryRun(positions, {
      targetVersion: body?.targetVersion,
      batchSize: body?.batchSize,
      resumeAfterBondId: body?.resumeAfterBondId,
      governanceApproved: body?.governanceApproved,
      migrationWindowOpen: body?.migrationWindowOpen,
    });
  }
}
