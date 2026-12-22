import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/permissions.decorator';
import { Permission } from '../auth/rbac';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { StatusService } from './status.service';
import { ComponentStatus, MaintenanceWindowRecord, MaintenanceWindowStatus, StatusReport } from './status.interface';
import { ScheduleMaintenanceDto } from './dto/schedule-maintenance.dto';
import { ArchiveMaintenanceDto } from './dto/archive-maintenance.dto';
import { ReleaseGateService } from './release-gate/release-gate.service';
import {
  ReleaseGateEvaluation,
  ReleaseGateBypassInfo,
  ReleaseReadinessGateReport,
  ReleaseReadinessHistoryEntry,
} from './release-gate/release-gate.interface';
import { ReleaseGateBypassDto } from './release-gate/dto/release-gate-bypass.dto';
import { RecoveryEvidenceDto } from './release-gate/dto/recovery-evidence.dto';
import { RecoveryEvidenceService, RecoveryEvidenceSubmitResult } from '../release/recovery-evidence.service';
import { RecoveryEvidenceRecord } from '../release/recovery-evidence';
import { EventSchemaDriftOverview, EventSchemaDriftService } from '../common/contracts/event-schema-drift.service';

/** An admin-facing window: the record plus its derived schedule state. */
type MaintenanceWindowView = MaintenanceWindowRecord & { status: MaintenanceWindowStatus };

export class PauseProtocolDto {
  reason!: string;
}

export class SetComponentStatusDto {
  status!: ComponentStatus;
  notice?: string;
}

@ApiTags('status')
@Controller('status')
export class StatusController {
  constructor(
    private readonly status: StatusService,
    private readonly releaseGate: ReleaseGateService,
    private readonly recoveryEvidence: RecoveryEvidenceService,
    private readonly schemaDrift: EventSchemaDriftService,
  ) {}

  /** Public, unauthenticated status feed (issue #303 & #370). No guard: this is meant to be embeddable on a public status page. */
  @Get()
  getStatus(): Promise<StatusReport> {
    return this.status.getPublicStatus();
  }

  /**
   * Release Gate status for contract/API schema compatibility (#473).
   * Embeddable / monitorable in deployment pipelines.
   */
  @Get('release-gate')
  getReleaseGateStatus(): Promise<ReleaseGateEvaluation> {
    return this.releaseGate.evaluateReleaseGate(false);
  }

  /**
   * Trigger an on-demand, non-cached release gate evaluation run (#473).
   * Requires administrative incident/maintenance permission.
   */
  @Post('release-gate/evaluate')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  evaluateReleaseGate(): Promise<ReleaseGateEvaluation> {
    return this.releaseGate.evaluateReleaseGate(true);
  }

  /**
   * Configure administrative bypass for release gate (#473, #737).
   * Used for emergency deployments or canary environments.
   */
  @Post('release-gate/bypass')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  setReleaseGateBypass(
    @Body() dto: ReleaseGateBypassDto,
    @Req() req: AuthenticatedRequest,
  ): ReleaseGateBypassInfo {
    return this.releaseGate.setBypassAuthorized(
      req.user,
      dto.enable,
      dto.reason,
      dto.expiresAt,
    );
  }

  /**
   * Full release readiness gate evaluation (#737): contract schema & callables,
   * storage fixtures, migration readiness, protocol status, and unified rollback plan.
   */
  @Get('release-gate/readiness')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  getReleaseReadinessGate(
    @Req() req: AuthenticatedRequest,
    @Query('migrationIds') migrationIds?: string,
    @Query('maxRpcRetries') maxRpcRetriesStr?: string,
  ): Promise<ReleaseReadinessGateReport> {
    const releaseMigrationIds = migrationIds
      ?.split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const maxRpcRetries = maxRpcRetriesStr !== undefined ? Number(maxRpcRetriesStr) : undefined;
    if (maxRpcRetries !== undefined && !Number.isInteger(maxRpcRetries)) {
      throw new BadRequestException('maxRpcRetries must be an integer');
    }
    return this.releaseGate.evaluateReadinessGate(
      {
        forceRefresh: false,
        releaseMigrationIds: releaseMigrationIds?.length ? releaseMigrationIds : undefined,
        maxRpcRetries,
        requireAuth: true,
      },
      req.user,
    );
  }

  /**
   * Trigger a forced, non-cached release readiness gate evaluation (#737).
   */
  @Post('release-gate/readiness/evaluate')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  evaluateReleaseReadinessGate(
    @Req() req: AuthenticatedRequest,
    @Body()
    body?: {
      releaseMigrationIds?: string[];
      maxRpcRetries?: number;
      maxDryRunAgeMs?: number;
      maxEvidenceAgeMs?: number;
    },
  ): Promise<ReleaseReadinessGateReport> {
    return this.releaseGate.evaluateReadinessGate(
      {
        forceRefresh: true,
        releaseMigrationIds: body?.releaseMigrationIds,
        maxRpcRetries: body?.maxRpcRetries,
        maxDryRunAgeMs: body?.maxDryRunAgeMs,
        maxEvidenceAgeMs: body?.maxEvidenceAgeMs,
        requireAuth: true,
      },
      req.user,
    );
  }

  /**
   * Inspect recent release readiness gate evaluation history (#737).
   */
  @Get('release-gate/history')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  getReleaseReadinessHistory(@Req() req: AuthenticatedRequest): ReleaseReadinessHistoryEntry[] {
    return this.releaseGate.getReadinessHistory(req.user);
  }

  /**
   * Record rollback-drill or snapshot-restore evidence for a release migration (#688).
   * Idempotent per evidenceId: an identical resubmission returns `replayed: true`;
   * reusing an id with different content is 409.
   */
  @Post('release-gate/recovery-evidence')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  submitRecoveryEvidence(
    @Body() dto: RecoveryEvidenceDto,
    @Req() req: AuthenticatedRequest,
  ): RecoveryEvidenceSubmitResult {
    return this.recoveryEvidence.submit(req.user, dto);
  }

  /** Recorded recovery evidence, newest first (#688). */
  @Get('release-gate/recovery-evidence')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  listRecoveryEvidence(
    @Req() req: AuthenticatedRequest,
    @Query('migrationId') migrationId?: string,
  ): RecoveryEvidenceRecord[] {
    return this.recoveryEvidence.list(req.user, migrationId);
  }

  /** Static (baseline) and runtime (observed) event schema drift (#541). */
  @Get('event-schema-drift')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  getEventSchemaDrift(@Req() req: AuthenticatedRequest): EventSchemaDriftOverview {
    return this.schemaDrift.overview(req.user);
  }

  @Post('maintenance')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.CREATED)
  scheduleMaintenance(
    @Body() dto: ScheduleMaintenanceDto,
    @Req() req: AuthenticatedRequest,
  ): MaintenanceWindowRecord {
    return this.status.scheduleMaintenance(dto.title, dto.startsAt, dto.endsAt, req.user.walletAddress);
  }

  /**
   * Every window, including archived ones when `?includeArchived=true`, so an
   * operator can see what was withdrawn and why. The public feed never
   * includes archived windows.
   */
  @Get('maintenance')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  listMaintenance(
    @Query('includeArchived') includeArchived?: string,
  ): MaintenanceWindowView[] {
    return this.status.listMaintenance({ includeArchived: includeArchived === 'true' });
  }

  /** Withdraw a window by archiving it. A reason is mandatory. */
  @Post('maintenance/:id/archive')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  archiveMaintenance(
    @Param('id') id: string,
    @Body() dto: ArchiveMaintenanceDto,
    @Req() req: AuthenticatedRequest,
  ): MaintenanceWindowRecord {
    return this.status.archiveMaintenance(id, req.user.walletAddress, dto.reason);
  }

  /** Re-publish a withdrawn window. The archive stays in its history. */
  @Post('maintenance/:id/restore')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  restoreMaintenance(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ): MaintenanceWindowRecord {
    return this.status.restoreMaintenance(id, req.user.walletAddress);
  }

  /** Emergency operator command to pause all protocol state mutations. */
  @Post('pause')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  pauseProtocol(
    @Body() dto: PauseProtocolDto,
    @Req() req: AuthenticatedRequest,
  ): { status: string; paused: boolean } {
    this.status.pauseProtocol(dto.reason, req.user.walletAddress);
    return { status: 'paused', paused: true };
  }

  /** Operator command to resume protocol mutations. */
  @Post('resume')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  resumeProtocol(
    @Req() req: AuthenticatedRequest,
  ): { status: string; paused: boolean } {
    this.status.resumeProtocol(req.user.walletAddress);
    return { status: 'operational', paused: false };
  }

  /** Set individual component status override (e.g. degrade, pause, or place in maintenance). */
  @Post('component/:name')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  setComponentStatus(
    @Param('name') name: string,
    @Body() dto: SetComponentStatusDto,
    @Req() req: AuthenticatedRequest,
  ): { component: string; status: ComponentStatus } {
    this.status.setComponentStatus(name, dto.status, dto.notice, req.user.walletAddress);
    return { component: name, status: dto.status };
  }

  /** Clear individual component status override. */
  @Delete('component/:name')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.MANAGE_INCIDENTS)
  @HttpCode(HttpStatus.OK)
  clearComponentOverride(
    @Param('name') name: string,
  ): { component: string; cleared: boolean } {
    this.status.clearComponentOverride(name);
    return { component: name, cleared: true };
  }
}
