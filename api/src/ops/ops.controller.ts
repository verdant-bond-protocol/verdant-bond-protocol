import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { OpsService } from './ops.service';
import { OpsDashboardResponse } from './interfaces/ops-dashboard.interface';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import {
  DataRetentionService,
  RetentionEnforcementVerificationReport,
  VerifiedCleanupResult,
} from './data-retention.service';
import { SyntheticJourneyMonitor, SyntheticJourneyConfig, JourneyReport, JourneyRuntime } from './synthetic-journey.monitor';

@Controller('ops')
export class OpsController {
  constructor(
    private readonly opsService: OpsService,
    @Optional() private readonly dataRetention?: DataRetentionService,
  ) {}

  /**
   * Admin dashboard: shows health of oracle, marketplace, and bonds systems.
   */
  @Get('dashboard')
  @UseGuards(JwtAuthGuard, AdminGuard)
  async getDashboard(): Promise<OpsDashboardResponse> {
    return this.opsService.getDashboard();
  }

  /**
   * Run synthetic investor subscription journey (#421).
   * Tests the full end-to-end journey: readiness → list bonds → detail → preview → subscribe (optional).
   *
   * Query parameters:
   *   baseUrl: API origin (default: http://localhost:3000)
   *   amount: token amount to test (default: 1)
   *   bondId: specific bond to test (default: first subscribable)
   *   stepTimeoutMs: per-request timeout (default: 10000)
   *   maxAttempts: attempts for transient step faults (default: 1)
   *   retryDelayMs: delay before a transient retry (default: 0)
   *   write: if present, submit real subscription (never on mainnet)
   *
   * Returns latency, failures, and dependency blame for each step.
   */
  @Post('synthetic-journey')
  @UseGuards(JwtAuthGuard, AdminGuard)
  @HttpCode(HttpStatus.OK)
  async runSyntheticJourney(
    @Query('baseUrl') baseUrl?: string,
    @Query('amount') amountStr?: string,
    @Query('bondId') bondIdStr?: string,
    @Query('stepTimeoutMs') stepTimeoutMsStr?: string,
    @Query('maxAttempts') maxAttemptsStr?: string,
    @Query('retryDelayMs') retryDelayMsStr?: string,
    @Query('write') write?: string,
    @Body() writeConfig?: { token: string; investorAddress: string },
  ): Promise<JourneyReport> {
    const baseUrlFinal = (baseUrl ?? process.env.SYNTHETIC_BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
    const amount = amountStr ? parseInt(amountStr, 10) : 1;
    const bondId = bondIdStr ? parseInt(bondIdStr, 10) : undefined;
    const stepTimeoutMs = stepTimeoutMsStr ? parseInt(stepTimeoutMsStr, 10) : 10_000;

    const config: SyntheticJourneyConfig = {
      baseUrl: baseUrlFinal,
      amount,
      bondId,
      stepTimeoutMs,
      confirmTimeoutMs: 60_000,
      confirmPollMs: 5_000,
      maxAttempts: maxAttemptsStr ? parseInt(maxAttemptsStr, 10) : 1,
      retryDelayMs: retryDelayMsStr ? parseInt(retryDelayMsStr, 10) : 0,
      write: write && writeConfig ? writeConfig : undefined,
    };

    const runtime: JourneyRuntime = {
      fetch: fetch as unknown as typeof fetch,
      // `startedAt` is rendered with `new Date(...)`, so this must be epoch ms,
      // not the monotonic `performance.now()` clock.
      now: () => Date.now(),
      sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
      idempotencyKey: () => {
        const now = Date.now();
        const randomPart = Math.random().toString(36).slice(2, 11);
        return `synthetic-${now}-${randomPart}`;
      },
    };

    const monitor = new SyntheticJourneyMonitor(config, runtime);
    return monitor.run();
  }

  /**
   * Read-only verification of data retention enforcement across all classified
   * directories (#719). Requires authenticated admin privileges.
   */
  @Get('retention/verify')
  @UseGuards(JwtAuthGuard, AdminGuard)
  async verifyRetentionEnforcement(
    @Req() req: AuthenticatedRequest,
    @Query('maxHoldLoadAttempts') maxHoldLoadAttemptsStr?: string,
    @Query('requireProtectedRecords') requireProtectedRecords?: string,
  ): Promise<RetentionEnforcementVerificationReport> {
    if (!this.dataRetention) {
      throw new ServiceUnavailableException('Data retention service is not available');
    }
    const maxHoldLoadAttempts = maxHoldLoadAttemptsStr
      ? parseInt(maxHoldLoadAttemptsStr, 10)
      : 1;
    if (Number.isNaN(maxHoldLoadAttempts)) {
      throw new BadRequestException('maxHoldLoadAttempts must be an integer');
    }

    return this.dataRetention.verifyRetentionEnforcement(
      {
        id: req.user?.walletAddress,
        roles: req.user?.roles,
        isAdmin: true,
      },
      {
        maxHoldLoadAttempts,
        requireProtectedRecords: requireProtectedRecords === 'true',
      },
    );
  }

  /**
   * Execute preview -> enforce -> verify data retention cleanup (#719).
   * Requires authenticated admin privileges.
   */
  @Post('retention/verify-run')
  @UseGuards(JwtAuthGuard, AdminGuard)
  @HttpCode(HttpStatus.OK)
  async runVerifiedRetentionCleanup(
    @Req() req: AuthenticatedRequest,
    @Query('maxHoldLoadAttempts') maxHoldLoadAttemptsStr?: string,
    @Query('requireProtectedRecords') requireProtectedRecords?: string,
  ): Promise<VerifiedCleanupResult> {
    if (!this.dataRetention) {
      throw new ServiceUnavailableException('Data retention service is not available');
    }
    const maxHoldLoadAttempts = maxHoldLoadAttemptsStr
      ? parseInt(maxHoldLoadAttemptsStr, 10)
      : 1;
    if (Number.isNaN(maxHoldLoadAttempts)) {
      throw new BadRequestException('maxHoldLoadAttempts must be an integer');
    }

    return this.dataRetention.runVerifiedCleanup(
      {
        id: req.user?.walletAddress,
        roles: req.user?.roles,
        isAdmin: true,
      },
      {
        maxHoldLoadAttempts,
        requireProtectedRecords: requireProtectedRecords === 'true',
      },
    );
  }
}
