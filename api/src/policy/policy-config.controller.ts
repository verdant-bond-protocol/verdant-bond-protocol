import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Post,
  Put,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { IntentGuard } from '../common/guards/intent.guard';
import { RequireIntent } from '../common/decorators/require-intent.decorator';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import {
  PermissionDiffService,
  PolicyPermissionDiffPreviewResult,
} from '../auth/permission-diff.service';
import {
  PolicyConfigChangeDto,
  PolicyConfigRollbackDto,
  PolicyPermissionDiffPreviewDto,
  PolicySimulationRequestDto,
} from './dto/policy-config-change.dto';
import {
  PolicyConfigChangeOutcome,
  PolicyConfigChangeService,
  PolicyConfigSnapshot,
} from './policy-config-change.service';
import {
  PolicySimulationResult,
  PolicySimulationService,
} from './policy-simulation.service';
import { PolicyConfiguration } from './policy.interface';

const SIMULATION_BIGINT_FIELDS = [
  'minSubscriptionAmount',
  'maxSubscriptionAmount',
  'maxTotalHoldings',
] as const;

/**
 * Administrative policy configuration (#408, #720, #726). Admin-only; mutations
 * also need a signed step-up intent, like every other admin mutation. Evidence
 * is read through the existing audit API, served at
 * `/api/api/v1/audit/{history,verify,evidence}/admin-config/policy` (the audit
 * controller's own `api/v1` path stacks with the global `api` prefix).
 */
@ApiTags('admin-config')
@ApiBearerAuth()
@Controller('admin/config/policy')
@UseGuards(JwtAuthGuard, AdminGuard)
export class PolicyConfigController {
  constructor(
    private readonly changes: PolicyConfigChangeService,
    @Optional() private readonly permissionDiff?: PermissionDiffService,
    @Optional() private readonly simulation?: PolicySimulationService,
  ) {}

  @Get()
  getConfiguration(): PolicyConfigSnapshot {
    return this.changes.getConfiguration();
  }

  @Put()
  @UseGuards(IntentGuard)
  @RequireIntent('update_policy_config', 'id', 'policy')
  updateConfiguration(@Body() dto: PolicyConfigChangeDto, @Req() req: AuthenticatedRequest): Promise<PolicyConfigChangeOutcome> {
    return this.changes.apply({ ...dto, actor: req.user.walletAddress });
  }

  @Post('rollback')
  @UseGuards(IntentGuard)
  @RequireIntent('rollback_policy_config', 'targetChangeId')
  @HttpCode(HttpStatus.OK)
  rollback(@Body() dto: PolicyConfigRollbackDto, @Req() req: AuthenticatedRequest): Promise<PolicyConfigChangeOutcome> {
    return this.changes.rollback({ ...dto, actor: req.user.walletAddress });
  }

  /**
   * Read-only permission-diff preview before applying role/policy changes (#726).
   * Admin-only; does not mutate any live role or policy state.
   */
  @Post('permission-diff/preview')
  @HttpCode(HttpStatus.OK)
  previewPermissionDiff(
    @Body() dto: PolicyPermissionDiffPreviewDto,
    @Req() req: AuthenticatedRequest,
  ): PolicyPermissionDiffPreviewResult {
    if (!this.permissionDiff) {
      throw new ServiceUnavailableException('Permission diff preview service is unavailable');
    }
    return this.permissionDiff.previewBeforePolicyChange({
      previewId: dto.previewId,
      actorRole: 'ADMIN',
      actorAddress: req.user.walletAddress,
      before: dto.before,
      after: dto.after,
    });
  }

  /**
   * Read-only policy simulation with affected-record preview (#720).
   * Admin-only; evaluates proposed configuration overlays without mutating live policy state.
   */
  @Post('simulate')
  @HttpCode(HttpStatus.OK)
  simulatePolicy(
    @Body() dto: PolicySimulationRequestDto,
  ): PolicySimulationResult {
    if (!this.simulation) {
      throw new ServiceUnavailableException('Policy simulation service is unavailable');
    }
    return this.simulation.simulatePolicyChange({
      userRole: 'ADMIN',
      simulationId: dto.simulationId,
      maxExamples: dto.maxExamples,
      expectedConfigHash: dto.expectedConfigHash,
      proposedConfig: this.parseProposedConfig(dto.proposedConfig),
      records: dto.records,
    });
  }

  private parseProposedConfig(raw: Record<string, unknown>): Partial<PolicyConfiguration> {
    const parsed: Record<string, unknown> = { ...raw };
    for (const key of SIMULATION_BIGINT_FIELDS) {
      if (parsed[key] !== undefined) {
        const value = parsed[key];
        if (typeof value === 'bigint') continue;
        if (
          (typeof value === 'string' && /^-?\d+$/.test(value)) ||
          (typeof value === 'number' && Number.isInteger(value))
        ) {
          parsed[key] = BigInt(value);
        } else {
          throw new BadRequestException(`${key} must be an integer or decimal integer string`);
        }
      }
    }
    return parsed as Partial<PolicyConfiguration>;
  }
}
