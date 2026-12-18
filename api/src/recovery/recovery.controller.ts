import { Controller, Post, Get, Param, Body, UseGuards, Optional, Req, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import { RecoveryService } from './recovery.service';
import { RecoveryOperation } from './recovery.interface';
import {
  AuthorizedRollbackVerificationReport,
  RollbackVerificationInput,
  RollbackVerificationService,
} from './rollback-verification.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';

/**
 * Recovery API (issue #261, #725).
 *
 * Starting and resuming an operation is authenticated for the owning
 * principal; diagnostics, abandonment, and deployment rollback verification
 * are admin-only because they expose system-wide operational state.
 */
@Controller('api/v1/recovery')
@UseGuards(JwtAuthGuard)
export class RecoveryController {
  constructor(
    private readonly recovery: RecoveryService,
    @Optional() private readonly rollbackVerification?: RollbackVerificationService,
  ) {}

  /** Read-only deployment rollback verification (#725). Admin-only. */
  @Post('rollback/verify')
  @UseGuards(AdminGuard)
  verifyDeploymentRollback(
    @Body() body: Omit<RollbackVerificationInput, 'bondRecords'> & {
      bondRecords?: Array<{ id: number; status: string; totalIssued: string | number; holderCount: number }>;
    },
    @Req() req: AuthenticatedRequest,
  ): AuthorizedRollbackVerificationReport {
    if (!this.rollbackVerification) {
      throw new ServiceUnavailableException('Rollback verification service is unavailable');
    }
    if (!body?.targetVersion || typeof body.targetVersion !== 'string') {
      throw new BadRequestException('targetVersion is required');
    }
    const bondRecords = body.bondRecords?.map((bond) => {
      try {
        return { ...bond, totalIssued: BigInt(bond.totalIssued) };
      } catch {
        throw new BadRequestException(`Invalid totalIssued amount on bond ${bond.id}`);
      }
    });
    return this.rollbackVerification.verifyRollbackAuthorized(
      { ...body, bondRecords },
      { role: 'ADMIN', address: req?.user?.walletAddress },
    );
  }

  /** Resume from the last checkpoint. Idempotent; never re-applies side effects. */
  @Post(':operationId/resume')
  async resume(@Param('operationId') operationId: string): Promise<RecoveryOperation> {
    return this.recovery.resume(operationId);
  }

  /** User-visible next steps after an interruption. */
  @Get(':operationId/actions')
  async actions(@Param('operationId') operationId: string) {
    return this.recovery.getUserActions(operationId);
  }

  @Get(':operationId')
  async operation(@Param('operationId') operationId: string) {
    return this.recovery.getOperation(operationId);
  }

  @Get('diagnostics')
  @UseGuards(AdminGuard)
  async diagnostics(@Body() body: { stuckAfterMs?: number } = {}) {
    return this.recovery.getDiagnostics(Date.now());
  }

  @Post(':operationId/abandon')
  @UseGuards(AdminGuard)
  async abandon(
    @Param('operationId') operationId: string,
    @Body() body: { olderThanMs?: number },
  ): Promise<{ abandoned: boolean }> {
    const abandoned = await this.recovery.markAbandoned(operationId, body?.olderThanMs);
    return { abandoned };
  }
}
