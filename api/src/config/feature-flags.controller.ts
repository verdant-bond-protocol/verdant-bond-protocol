import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  FeatureFlag,
  FeatureFlagsService,
  FeatureRolloutActor,
  FeatureRolloutTransitionRequest,
} from './feature-flags.service';
import {
  FeatureFlagsRollbackService,
  AuthorizedReEnableOptions,
} from './feature-flags-rollback.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';

const VALID_FLAG_VALUES = new Set<string>(Object.values(FeatureFlag));

function toActor(req: AuthenticatedRequest): FeatureRolloutActor {
  const user = req.user;
  return {
    id: user?.walletAddress ?? 'unknown',
    role: user?.roles?.[0],
    permissions: user?.permissions,
  };
}

function assertValidFlag(flag: string): FeatureFlag {
  if (!VALID_FLAG_VALUES.has(flag)) {
    throw new BadRequestException(`Unknown feature flag: ${flag}`);
  }
  return flag as FeatureFlag;
}

@Controller('feature-flags')
@UseGuards(JwtAuthGuard, AdminGuard)
export class FeatureFlagsController {
  constructor(
    private readonly featureFlagsService: FeatureFlagsService,
    private readonly rollbackService: FeatureFlagsRollbackService,
  ) {}

  /**
   * Read-only snapshot of every feature flag state, audit summary, and
   * rollback snapshot depth. Safe for admin dashboards.
   */
  @Get()
  getAllFlags() {
    const flags = this.featureFlagsService.getAllFlags();
    const rollbackStatuses = this.rollbackService.getAllRollbackStatuses();
    return {
      flags,
      rollback: rollbackStatuses,
      auditEntryCount: this.featureFlagsService.getAuditLog().length,
    };
  }

  /**
   * Detailed state for a single flag including audit trail and rollback depth.
   */
  @Get(':flag')
  getFlag(@Param('flag') flag: string) {
    const validFlag = assertValidFlag(flag);
    const state = this.featureFlagsService.getAllFlags()[validFlag];
    const rollbackStatus = this.rollbackService.getRollbackStatus(validFlag);
    return {
      state,
      rollbackStatus,
      auditLog: this.featureFlagsService.getFlagAuditLog(validFlag),
      snapshotDepth: this.featureFlagsService.getRollbackSnapshotDepth(validFlag),
    };
  }

  /**
   * Perform a guarded rollout transition (enable / canary / set_percentage /
   * disable / emergency_disable). Requires RBAC and an operational reason.
   */
  @Post(':flag/transition')
  @HttpCode(HttpStatus.OK)
  transitionFeature(
    @Param('flag') flag: string,
    @Body() body: Omit<FeatureRolloutTransitionRequest, 'flag'>,
    @Req() req: AuthenticatedRequest,
  ) {
    const validFlag = assertValidFlag(flag);
    const actor = toActor(req);
    return this.featureFlagsService.transitionFeature(
      { ...body, flag: validFlag },
      actor,
    );
  }

  /**
   * Emergency disable a flag immediately. Accepts a broader RBAC set
   * (includes settlement_manager) for incident response.
   */
  @Post(':flag/emergency-disable')
  @HttpCode(HttpStatus.OK)
  emergencyDisable(
    @Param('flag') flag: string,
    @Body() body: { reason: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const validFlag = assertValidFlag(flag);
    if (!body?.reason || typeof body.reason !== 'string' || body.reason.trim().length === 0) {
      throw new BadRequestException('A non-empty reason is required for emergency disable');
    }
    const actor = toActor(req);
    return this.featureFlagsService.transitionFeature(
      { flag: validFlag, action: 'emergency_disable', reason: body.reason.trim() },
      actor,
    );
  }

  /**
   * Roll back a flag to its most recent snapshot. Requires maintainer/admin.
   */
  @Post(':flag/rollback')
  @HttpCode(HttpStatus.OK)
  rollbackFeature(
    @Param('flag') flag: string,
    @Body() body: { reason?: string; operationId?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const validFlag = assertValidFlag(flag);
    const actor = toActor(req);
    return this.featureFlagsService.rollbackFeatureState(
      validFlag,
      actor,
      body?.reason ?? 'Manual state rollback via API',
      body?.operationId,
    );
  }

  /**
   * Authorized re-enable after automatic rollback, with optional cooldown and
   * canary recovery mode.
   */
  @Post(':flag/re-enable')
  @HttpCode(HttpStatus.OK)
  reEnableAfterRollback(
    @Param('flag') flag: string,
    @Body() body: AuthorizedReEnableOptions,
    @Req() req: AuthenticatedRequest,
  ) {
    const validFlag = assertValidFlag(flag);
    const actor = toActor(req);
    return this.rollbackService.authorizedReEnableAfterRollback(
      validFlag,
      actor,
      body ?? {},
    );
  }

  /**
   * Health verification for a flag before promotion.
   */
  @Get(':flag/health')
  verifyHealth(@Param('flag') flag: string) {
    const validFlag = assertValidFlag(flag);
    return this.rollbackService.verifyHealthBeforeRollout(validFlag);
  }
}
